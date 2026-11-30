import { contacts, conversations, eq, jobs, messages, withTenant, whatsappAccounts } from "@cergo/db";
import { IntegrationError } from "@cergo/integrations";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { getContact } from "../contacts/service";
import { createHotelFixture, createTestDeps, resetDatabase } from "../testing";
import {
  connectWhatsapp,
  getConversation,
  listConversations,
  processWhatsappEvent,
  receiveWhatsappWebhook,
  sendQueuedMessage,
  sendStaffMessage,
  updateConversation,
} from "./service";

const deps = createTestDeps();
afterAll(() => deps.close());

const PHONE_ID = "1098765432";
let seq = 0;

function inbound(from: string, text: string, opts: { name?: string; at?: Date; phoneId?: string } = {}) {
  const id = `wamid.in.${++seq}`;
  return {
    id,
    body: JSON.stringify({
      object: "whatsapp_business_account",
      entry: [
        {
          id: "WABA1",
          changes: [
            {
              field: "messages",
              value: {
                messaging_product: "whatsapp",
                metadata: { display_phone_number: "5492944000000", phone_number_id: opts.phoneId ?? PHONE_ID },
                contacts: [{ wa_id: from, profile: { name: opts.name ?? "Laura" } }],
                messages: [{ from, id, timestamp: String(Math.floor((opts.at ?? new Date()).getTime() / 1000)), type: "text", text: { body: text } }],
              },
            },
          ],
        },
      ],
    }),
  };
}

function wrap(field: string, value: Record<string, unknown>) {
  return JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "WABA1", changes: [{ field, value: { metadata: { phone_number_id: PHONE_ID }, ...value } }] }] });
}

async function deliver(body: string) {
  const r = await receiveWhatsappWebhook(deps, body);
  expect(r.accepted).toBe(true);
  return r.eventId ? processWhatsappEvent(deps, r.eventId) : [];
}

async function connectedHotel(name = "Casa del Lago", phoneId = PHONE_ID) {
  const fx = await createHotelFixture(deps, { name });
  await connectWhatsapp(deps, fx.hotelId, { code: "abc123", wabaId: "1234567", phoneNumberId: phoneId }, { userId: fx.staffId });
  return fx;
}

describe("WhatsApp", () => {
  beforeEach(() => resetDatabase(deps.db));

  it("conecta el número del hotel y guarda el token cifrado", async () => {
    const fx = await connectedHotel();
    const [acc] = await deps.db.select().from(whatsappAccounts);
    expect(acc?.hotelId).toBe(fx.hotelId);
    expect(acc?.accessTokenEnc).not.toContain("token-de-prueba");
    const other = await createHotelFixture(deps, { name: "Otro" });
    await expect(
      connectWhatsapp(deps, other.hotelId, { code: "x1234", wabaId: "1234567", phoneNumberId: PHONE_ID }, { userId: other.staffId }),
    ).rejects.toThrow(/otro hotel/);
  });

  it("un mensaje entrante crea la ficha, el chat y el mensaje, una sola vez", async () => {
    const fx = await connectedHotel();
    const msg = inbound("5492944111111", "Hola, ¿tienen lugar para el finde largo?", { name: "Laura Pérez" });
    await deliver(msg.body);
    // Meta reintenta el mismo evento y también puede mandar el mismo mensaje en otro evento.
    expect((await receiveWhatsappWebhook(deps, msg.body)).duplicate).toBe(true);
    await deliver(wrap("messages", { contacts: [{ wa_id: "5492944111111" }], messages: [JSON.parse(msg.body).entry[0].changes[0].value.messages[0]] }));

    expect(await deps.db.select().from(messages)).toHaveLength(1);
    const [c] = await deps.db.select().from(contacts);
    expect(c?.name).toBe("Laura Pérez");
    expect(c?.phone).toBe("+5492944111111");
    const list = await withTenant(deps.db, fx.hotelId, (tx) => listConversations(tx, fx.hotelId, fx.staffId, { status: "open", filter: "all", limit: 10 }));
    expect(list.items).toHaveLength(1);
    expect(list.items[0]?.unread).toBe(1);
    expect(list.items[0]?.mode).toBe("bot");
    expect(list.items[0]?.lastPreview).toContain("finde largo");
    const found = await withTenant(deps.db, fx.hotelId, (tx) => listConversations(tx, fx.hotelId, fx.staffId, { status: "all", filter: "all", q: "finde", limit: 10 }));
    expect(found.items).toHaveLength(1);
  });

  it("une el chat con la ficha de quien antes llamó por teléfono", async () => {
    const fx = await connectedHotel();
    const contactId = await withTenant(deps.db, fx.hotelId, async (tx) => {
      const [row] = await tx.insert(contacts).values({ hotelId: fx.hotelId, phone: "+542944111111", phoneKey: "+542944111111", name: "Laura" }).returning();
      return row!.id;
    });
    await deliver(inbound("5492944111111", "Hola de nuevo").body);
    expect(await deps.db.select().from(contacts)).toHaveLength(1);
    const detail = await withTenant(deps.db, fx.hotelId, (tx) => getContact(tx, fx.hotelId, contactId));
    expect(detail.activity.map((a) => a.type)).toContain("conversation");
  });

  it("recepción contesta desde el panel: pausa al agente y el mensaje sale por la cola", async () => {
    const fx = await connectedHotel();
    await deliver(inbound("5492944111111", "¿Aceptan perros?").body);
    const [conv] = await deps.db.select().from(conversations);
    const detail = await withTenant(deps.db, fx.hotelId, (tx) => sendStaffMessage(tx, fx.hotelId, conv!.id, "Sí, perros chicos. ¡Te esperamos!", { userId: fx.staffId }));
    expect(detail.mode).toBe("human");
    expect(detail.botPausedUntil).toBeTruthy();
    expect(detail.messages.at(-1)?.status).toBe("queued");
    const [job] = await deps.db.select().from(jobs).where(eq(jobs.queue, "whatsapp.send"));
    await sendQueuedMessage(deps, job!.payload.messageId as string);
    expect(deps.whatsappCloud.sent.at(-1)?.to).toBe("+5492944111111");
    const after = await withTenant(deps.db, fx.hotelId, (tx) => getConversation(tx, fx.hotelId, conv!.id));
    expect(after.messages.at(-1)?.status).toBe("sent");

    // Los estados de Meta avanzan, nunca retroceden.
    const wamid = deps.whatsappCloud.sent.at(-1)!.id;
    await deliver(wrap("messages", { statuses: [{ id: wamid, status: "read", timestamp: "1" }] }));
    await deliver(wrap("messages", { statuses: [{ id: wamid, status: "delivered", timestamp: "2" }] }));
    const [sent] = await deps.db.select().from(messages).where(eq(messages.externalId, wamid));
    expect(sent?.status).toBe("read");

    const back = await withTenant(deps.db, fx.hotelId, (tx) => updateConversation(tx, fx.hotelId, conv!.id, { mode: "bot" }, { userId: fx.staffId }));
    expect(back.mode).toBe("bot");
  });

  it("no deja escribir texto libre pasadas 24 h del último mensaje del huésped", async () => {
    const fx = await connectedHotel();
    await deliver(inbound("5492944111111", "Hola", { at: new Date(Date.now() - 25 * 3600 * 1000) }).body);
    const [conv] = await deps.db.select().from(conversations);
    await expect(withTenant(deps.db, fx.hotelId, (tx) => sendStaffMessage(tx, fx.hotelId, conv!.id, "Hola!", { userId: fx.staffId }))).rejects.toThrow(/24 horas/);
  });

  it("lo que el hotel escribe desde el celular aparece en el chat y pausa al agente", async () => {
    await connectedHotel();
    await deliver(inbound("5492944111111", "Hola").body);
    await deliver(
      wrap("smb_message_echoes", {
        message_echoes: [{ from: "5492944000000", to: "5492944111111", id: "wamid.echo.1", timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: "Hola Laura, soy Ana de recepción" } }],
      }),
    );
    const [conv] = await deps.db.select().from(conversations);
    expect(conv?.mode).toBe("human");
    const all = await deps.db.select().from(messages);
    expect(all.find((m) => m.author === "hotel_app")?.text).toContain("Ana de recepción");
  });

  it("si Meta rechaza el envío, el mensaje queda fallido con el motivo", async () => {
    const fx = await connectedHotel();
    await deliver(inbound("5492944111111", "Hola").body);
    const [conv] = await deps.db.select().from(conversations);
    await withTenant(deps.db, fx.hotelId, (tx) => sendStaffMessage(tx, fx.hotelId, conv!.id, "Hola", { userId: fx.staffId }));
    const [job] = await deps.db.select().from(jobs).where(eq(jobs.queue, "whatsapp.send"));
    deps.whatsappCloud.failNext = new IntegrationError("whatsapp", "HTTP 400: número inválido", 400, false);
    await sendQueuedMessage(deps, job!.payload.messageId as string);
    const [m] = await deps.db.select().from(messages).where(eq(messages.author, "staff"));
    expect(m?.status).toBe("failed");
    expect(m?.error).toContain("número inválido");
  });

  it("un hotel no ve los chats de otro", async () => {
    const a = await connectedHotel("A", "111111");
    const b = await connectedHotel("B", "222222");
    await deliver(inbound("5491100000000", "Hola A", { phoneId: "111111" }).body);
    await deliver(inbound("5491100000000", "Hola B", { phoneId: "222222" }).body);
    const seenByA = await withTenant(deps.db, a.hotelId, (tx) => tx.select().from(messages));
    expect(seenByA.map((m) => m.text)).toEqual(["Hola A"]);
    const [convB] = await deps.db.select().from(conversations).where(eq(conversations.hotelId, b.hotelId));
    await expect(withTenant(deps.db, a.hotelId, (tx) => getConversation(tx, a.hotelId, convB!.id))).rejects.toThrow(/no encontrada/);
  });
});
