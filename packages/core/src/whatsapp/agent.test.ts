import { agentConfigSchema, type AgentConfig } from "@cergo/contracts";
import { bookings, contacts, conversations, eq, handoffs, jobs, messages, withTenant } from "@cergo/db";
import { ScriptedChatAgent, type ChatRunInput } from "@cergo/integrations";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { performPublish, requestPublish, saveDraft } from "../agent/service";
import type { Deps } from "../deps";
import { addDays, localDay } from "../hours";
import { createHotelFixture, createTestDeps, resetDatabase } from "../testing";
import { runWhatsappAgentReply } from "./agent";
import { connectWhatsapp, processWhatsappEvent, receiveWhatsappWebhook, sendStaffMessage } from "./service";

type Step = { tools?: { name: string; input: unknown }[]; text?: string };
let script: (input: ChatRunInput) => Step[] = () => [];
const llm = new ScriptedChatAgent((input) => script(input));
const deps = createTestDeps({ chatAgent: llm });
afterAll(() => deps.close());

const TZ = "America/Argentina/Buenos_Aires";
const PHONE_ID = "1098765432";
const GUEST = "5492944111111";
let seq = 0;

function config(): AgentConfig {
  return agentConfigSchema.parse({
    hotel: { name: "Casa del Lago", city: "Bariloche", checkIn: "15:00", checkOut: "11:00" },
    greeting: "Hola, {{hotel_nombre}}, ¿en qué te ayudo?",
    rooms: [
      { name: "Doble Estándar", capacity: "2 adultos", rateUsd: 110, highSeasonRateUsd: 150 },
      { name: "Suite Lago", capacity: "2 adultos", rateUsd: 220, highSeasonRateUsd: 300 },
    ],
    receptionHours: { "0": [], "1": [], "2": [], "3": [], "4": [], "5": [], "6": [] },
    whatsappNotes: "Si piden fotos, mandá el link de la web.",
  });
}

async function setupHotel() {
  const fx = await createHotelFixture(deps, { name: "Casa del Lago", elevenlabsAgentId: "agent_casa_lago" });
  const actor = { userId: fx.staffId };
  const draft = await withTenant(deps.db, fx.hotelId, (tx) => saveDraft(tx, fx.hotelId, { config: config() }, actor));
  await withTenant(deps.db, fx.hotelId, (tx) => requestPublish(deps, tx, fx.hotelId, { versionId: draft.id }, actor));
  await performPublish(deps, draft.id);
  await connectWhatsapp(deps, fx.hotelId, { code: "abc123", wabaId: "1234567", phoneNumberId: PHONE_ID }, { userId: fx.staffId });
  return fx;
}

async function guestSays(text: string) {
  const id = `wamid.in.${++seq}`;
  const body = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [
      {
        id: "WABA1",
        changes: [
          {
            field: "messages",
            value: {
              metadata: { phone_number_id: PHONE_ID },
              contacts: [{ wa_id: GUEST, profile: { name: "Laura" } }],
              messages: [{ from: GUEST, id, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: text } }],
            },
          },
        ],
      },
    ],
  });
  const r = await receiveWhatsappWebhook(deps, body);
  const [ingested] = await processWhatsappEvent(deps, r.eventId!);
  return ingested!;
}

const agentReplies = () =>
  deps.db
    .select()
    .from(messages)
    .where(eq(messages.author, "agent"))
    .then((rows) => rows.map((m) => m.text));

describe("agente de WhatsApp", () => {
  beforeEach(async () => {
    await resetDatabase(deps.db);
    llm.calls.length = 0;
    script = () => [];
  });

  it("cada mensaje del huésped encola una respuesta del agente", async () => {
    await setupHotel();
    const m = await guestSays("Hola!");
    const queued = await deps.db.select().from(jobs).where(eq(jobs.queue, "whatsapp.agent_reply"));
    expect(queued).toHaveLength(1);
    expect(queued[0]?.payload).toEqual({ messageId: m.messageId });
    expect(queued[0]!.runAt.getTime()).toBeGreaterThan(Date.now());
  });

  it("cotiza, anota lo que busca en la ficha y contesta por la cola de envío", async () => {
    await setupHotel();
    const checkIn = addDays(localDay(new Date(), TZ), 30);
    const checkOut = addDays(checkIn, 2);
    script = () => [
      {
        tools: [
          { name: "cotizar", input: { check_in: checkIn, check_out: checkOut, adults: 2 } },
          { name: "registrar_interes", input: { name: "Laura Gómez", interest: `2 adultos del ${checkIn} al ${checkOut}` } },
        ],
      },
      { text: "Para esas fechas la Doble Estándar sale USD 220 en total. ¿Te la reservo?" },
    ];
    const m = await guestSays(`Hola, precio para 2 del ${checkIn} al ${checkOut}?`);
    expect(await runWhatsappAgentReply(deps, m.messageId)).toBe("replied");

    const call = llm.calls[0]!;
    expect(call.system).toContain("WhatsApp");
    expect(call.system).toContain("Indicaciones solo para WhatsApp");
    expect(call.system).toContain("Doble Estándar");
    expect(call.context).toContain("+5492944111111");
    expect(call.history).toEqual([{ role: "user", text: `Hola, precio para 2 del ${checkIn} al ${checkOut}?` }]);

    expect(await agentReplies()).toEqual(["Para esas fechas la Doble Estándar sale USD 220 en total. ¿Te la reservo?"]);
    const [out] = await deps.db.select().from(messages).where(eq(messages.author, "agent"));
    expect(out?.status).toBe("queued");
    expect(await deps.db.select().from(jobs).where(eq(jobs.queue, "whatsapp.send"))).toHaveLength(1);

    const [contact] = await deps.db.select().from(contacts);
    expect(contact?.name).toBe("Laura"); // el nombre del perfil de WhatsApp no se pisa
    expect(contact?.interest).toContain("2 adultos");
    const [quote] = await deps.db.select().from(bookings);
    expect(quote?.kind).toBe("quote");
    expect(quote?.contactId).toBe(contact?.id);
    expect(quote?.conversationId).toMatch(/^wa:/);
  });

  it("si el huésped escribe varios mensajes seguidos, contesta una sola vez con todo", async () => {
    await setupHotel();
    script = () => [{ text: "¡Hola! Sí, aceptamos mascotas chicas." }];
    const first = await guestSays("Hola");
    const second = await guestSays("¿Aceptan perros?");
    expect(await runWhatsappAgentReply(deps, first.messageId)).toBe("superseded");
    expect(await runWhatsappAgentReply(deps, second.messageId)).toBe("replied");
    expect(llm.calls).toHaveLength(1);
    expect(llm.calls[0]!.history).toEqual([{ role: "user", text: "Hola\n¿Aceptan perros?" }]);
    expect(await agentReplies()).toHaveLength(1);
  });

  it("no contesta si recepción tomó el chat, y vuelve cuando vence la pausa", async () => {
    const fx = await setupHotel();
    script = () => [{ text: "Hola, ¿en qué te ayudo?" }];
    const m = await guestSays("Hola");
    await withTenant(deps.db, fx.hotelId, (tx) => sendStaffMessage(tx, fx.hotelId, m.conversationId, "Hola Laura, soy Ana de recepción", { userId: fx.staffId }));
    const again = await guestSays("Gracias Ana");
    expect(await runWhatsappAgentReply(deps, again.messageId)).toBe("bot_paused");

    await deps.db.update(conversations).set({ botPausedUntil: new Date(Date.now() - 1000) }).where(eq(conversations.id, m.conversationId));
    const later = await guestSays("¿Sigue en pie lo de mañana?");
    expect(await runWhatsappAgentReply(deps, later.messageId)).toBe("replied");
    const [conv] = await deps.db.select().from(conversations);
    expect(conv?.mode).toBe("bot");
    expect(llm.calls[0]!.history.map((t) => t.role)).toEqual(["user", "assistant", "user"]);
  });

  it("reserva con el teléfono del chat y deriva a recepción dentro de la ficha", async () => {
    await setupHotel();
    const checkIn = addDays(localDay(new Date(), TZ), 20);
    script = () => [
      {
        tools: [
          {
            name: "reservar",
            input: { guest_name: "Laura Gómez", guest_email: "laura@example.com", check_in: checkIn, check_out: addDays(checkIn, 3), adults: 2, room_type: "Suite Lago" },
          },
          { name: "derivar_a_recepcion", input: { reason: "Pide factura A", summary: "Reservó la Suite Lago y necesita factura A." } },
        ],
      },
      { text: "Listo, quedó cargada. Recepción te escribe por acá con el link de pago." },
    ];
    const m = await guestSays("Dale, reservala");
    expect(await runWhatsappAgentReply(deps, m.messageId)).toBe("replied");
    const [contact] = await deps.db.select().from(contacts);
    const [booking] = await deps.db.select().from(bookings);
    expect(booking?.guestPhone).toBe("+5492944111111");
    expect(booking?.contactId).toBe(contact?.id);
    expect(contact?.email).toBe("laura@example.com");
    const [h] = await deps.db.select().from(handoffs);
    expect(h?.contactId).toBe(contact?.id);
    expect(h?.reason).toBe("Pide factura A");
  });

  it("si una herramienta recibe datos inválidos, el modelo ve el error", async () => {
    await setupHotel();
    script = () => [{ tools: [{ name: "cotizar", input: { check_in: "mañana" } }], text: "¿Para qué fechas?" }];
    const m = await guestSays("precio?");
    await runWhatsappAgentReply(deps, m.messageId);
    expect(await deps.db.select().from(bookings)).toHaveLength(0);
  });

  it("si el agente se traba, deja un pendiente urgente para recepción", async () => {
    await setupHotel();
    const original = deps.chatAgent;
    (deps as Deps).chatAgent = {
      configured: true,
      run: async () => ({ text: "", toolCalls: [], stopReason: "max_steps", usage: { inputTokens: 0, outputTokens: 0 } }),
    };
    try {
      const m = await guestSays("Necesito ayuda");
      expect(await runWhatsappAgentReply(deps, m.messageId)).toBe("no_reply");
    } finally {
      (deps as Deps).chatAgent = original;
    }
    const [h] = await deps.db.select().from(handoffs);
    expect(h?.urgency).toBe("high");
    expect(h?.contactId).not.toBeNull();
    expect(await deps.db.select().from(jobs).where(eq(jobs.queue, "notify.handoff"))).toHaveLength(1);
  });

  it("sin configuración publicada, no contesta", async () => {
    const fx = await createHotelFixture(deps, { name: "Sin agente" });
    await connectWhatsapp(deps, fx.hotelId, { code: "abc123", wabaId: "1234567", phoneNumberId: PHONE_ID }, { userId: fx.staffId });
    const m = await guestSays("Hola");
    expect(await runWhatsappAgentReply(deps, m.messageId)).toBe("no_config");
    expect(llm.calls).toHaveLength(0);
  });
});
