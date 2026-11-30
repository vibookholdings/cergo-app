import { agentConfigSchema } from "@cergo/contracts";
import { bookings, calls, contacts, eq, handoffs, sql, withTenant } from "@cergo/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { performPublish, requestPublish, saveDraft } from "../agent/service";
import { processWebhookEvent, receiveElevenlabsEvent } from "../calls/ingest";
import { addDays, localDay } from "../hours";
import { addMemberFixture, createHotelFixture, createTestDeps, createUserFixture, resetDatabase } from "../testing";
import { authenticateTool, bookingTool, handoffTool, quoteTool } from "../tools/service";
import { backfillContacts, getContact, getContactsMeta, listContacts, normalizePhone, phoneKey, updateContact } from "./service";

describe("teléfonos", () => {
  it("normaliza a formato internacional", () => {
    expect(normalizePhone("+54 9 11 2233-4455")).toBe("+5491122334455");
    expect(normalizePhone("whatsapp:+5491122334455")).toBe("+5491122334455");
    expect(normalizePhone("011 2233-4455")).toBe("+541122334455");
    expect(normalizePhone("0054 11 2233 4455")).toBe("+541122334455");
    expect(normalizePhone("1122334455")).toBe("+541122334455");
    expect(normalizePhone("+1 (415) 555-0100")).toBe("+14155550100");
    expect(normalizePhone("123")).toBeNull();
    expect(normalizePhone("")).toBeNull();
    expect(normalizePhone(null)).toBeNull();
  });

  it("une el celular de WhatsApp (+549) con el de la llamada (+54)", () => {
    expect(phoneKey("+5491122334455")).toBe(phoneKey("+541122334455"));
    expect(phoneKey("+5215512345678")).toBe(phoneKey("+525512345678"));
    expect(phoneKey("+14155550100")).toBe("+14155550100");
  });
});

const deps = createTestDeps();
afterAll(() => deps.close());
const TZ = "America/Argentina/Buenos_Aires";

async function publishedHotel(name = "Casa del Lago", agentId = "agent_casa_lago") {
  const fx = await createHotelFixture(deps, { name, elevenlabsAgentId: agentId });
  const actor = { userId: fx.staffId };
  const config = agentConfigSchema.parse({
    hotel: { name, city: "Bariloche", checkIn: "15:00", checkOut: "11:00" },
    greeting: "Hola, {{hotel_nombre}}. ¿En qué te puedo ayudar?",
    rooms: [{ name: "Suite Lago", capacity: "2 adultos", rateUsd: 220, highSeasonRateUsd: 300 }],
    highSeason: [],
    faq: [],
    receptionHours: { "0": [], "1": [], "2": [], "3": [], "4": [], "5": [], "6": [] },
  });
  const draft = await withTenant(deps.db, fx.hotelId, (tx) => saveDraft(tx, fx.hotelId, { config }, actor));
  await withTenant(deps.db, fx.hotelId, (tx) => requestPublish(deps, tx, fx.hotelId, { versionId: draft.id }, actor));
  await performPublish(deps, draft.id);
  return fx;
}

function callPayload(conversationId: string, phone: string, agentId = "agent_casa_lago") {
  return {
    type: "post_call_transcription",
    event_timestamp: Math.floor(Date.now() / 1000),
    data: {
      agent_id: agentId,
      conversation_id: conversationId,
      status: "done",
      transcript: [
        { role: "agent", message: "Hola, Casa del Lago.", time_in_call_secs: 0 },
        { role: "user", message: "Quiero reservar la suite", time_in_call_secs: 3 },
      ],
      metadata: { start_time_unix_secs: Math.floor(Date.now() / 1000) - 60, call_duration_secs: 60, phone_call: { external_number: phone } },
      analysis: { call_successful: "success", transcript_summary: "Pidió reservar." },
    },
  };
}

async function ingest(payload: ReturnType<typeof callPayload>) {
  const { eventId } = await receiveElevenlabsEvent(deps, payload);
  await processWebhookEvent(deps, eventId!);
}

describe("CRM: fichas de contacto", () => {
  beforeEach(() => resetDatabase(deps.db));

  it("junta la llamada, la reserva y el pendiente del mismo huésped en una ficha", async () => {
    const fx = await publishedHotel();
    const ctx = await authenticateTool(deps, fx.toolToken);
    const checkIn = addDays(localDay(new Date(), TZ), 30);

    // Reserva durante la llamada, con el número escrito "a la WhatsApp" (+549...).
    await bookingTool(deps, ctx, {
      conversation_id: "conv-1",
      guest_name: "Laura Pérez",
      guest_phone: "+54 9 294 400-0000",
      guest_email: "Laura@Example.com",
      check_in: checkIn,
      check_out: addDays(checkIn, 2),
      adults: 2,
      children: 0,
      room_type: "Suite Lago",
    });
    // La telefonía informa el mismo número sin el 9.
    await ingest(callPayload("conv-1", "+542944000000"));
    // Otro día pide ayuda sin dejar teléfono: queda en la ficha por la llamada.
    await handoffTool(deps, ctx, { conversation_id: "conv-2", reason: "Cambio de fecha", urgency: "normal" });
    await ingest(callPayload("conv-2", "+542944000000"));

    const all = await deps.db.select().from(contacts);
    expect(all).toHaveLength(1);
    const c = all[0]!;
    expect(c.name).toBe("Laura Pérez");
    expect(c.email).toBe("laura@example.com");
    expect(c.phone).toBe("+5492944000000");

    const detail = await withTenant(deps.db, fx.hotelId, (tx) => getContact(tx, fx.hotelId, c.id));
    expect(detail.calls).toBe(2);
    expect(detail.bookings).toBe(1);
    expect(detail.openHandoffs).toBe(1);
    expect(detail.activity.map((a) => a.type).sort()).toEqual(["booking", "call", "call", "handoff"]);
    expect((await deps.db.select().from(handoffs))[0]?.contactId).toBe(c.id);
  });

  it("no crea fichas para las pruebas del panel", async () => {
    const fx = await publishedHotel();
    const ctx = await authenticateTool(deps, fx.toolToken);
    const checkIn = addDays(localDay(new Date(), TZ), 30);
    await bookingTool(deps, ctx, {
      cergo_test: "1",
      guest_name: "Prueba",
      guest_phone: "+5491100000000",
      check_in: checkIn,
      check_out: addDays(checkIn, 1),
      adults: 1,
      children: 0,
      room_type: "Suite Lago",
    });
    const payload = callPayload("conv-test", "+5491100000000");
    (payload.data as Record<string, unknown>).conversation_initiation_client_data = { dynamic_variables: { cergo_test: "1" } };
    await ingest(payload);
    expect(await deps.db.select().from(contacts)).toHaveLength(0);
  });

  it("busca por nombre o por teléfono en cualquier formato, y respeta lo que corrige el hotel", async () => {
    const fx = await publishedHotel();
    await ingest(callPayload("conv-a", "+5491122334455"));
    await ingest(callPayload("conv-b", "+5493515556677"));
    const [first] = await deps.db.select().from(contacts).where(eq(contacts.phone, "+5491122334455"));
    await withTenant(deps.db, fx.hotelId, (tx) =>
      updateContact(tx, fx.hotelId, first!.id, { name: "Martín Gómez", notes: "Prefiere planta baja" }, { userId: fx.staffId }),
    );

    const byName = await withTenant(deps.db, fx.hotelId, (tx) => listContacts(tx, fx.hotelId, { q: "martin", limit: 10 }));
    expect(byName.items.map((i) => i.id)).toEqual([first!.id]); // sin acento también lo encuentra
    const byPhone = await withTenant(deps.db, fx.hotelId, (tx) => listContacts(tx, fx.hotelId, { q: "11 2233-4455", limit: 10 }));
    expect(byPhone.items.map((i) => i.id)).toEqual([first!.id]);
    const page = await withTenant(deps.db, fx.hotelId, (tx) => listContacts(tx, fx.hotelId, { limit: 1 }));
    expect(page.items).toHaveLength(1);
    expect(page.nextCursor).toBeTruthy();

    // Una reserva posterior con otro nombre no pisa el que cargó el hotel.
    const ctx = await authenticateTool(deps, fx.toolToken);
    const checkIn = addDays(localDay(new Date(), TZ), 30);
    await bookingTool(deps, ctx, {
      guest_name: "Martin G",
      guest_phone: "11 2233 4455",
      check_in: checkIn,
      check_out: addDays(checkIn, 1),
      adults: 1,
      children: 0,
      room_type: "Suite Lago",
    });
    const [after] = await deps.db.select().from(contacts).where(eq(contacts.id, first!.id));
    expect(after?.name).toBe("Martín Gómez");
    expect(await deps.db.select().from(contacts)).toHaveLength(2);
  });

  it("un hotel no ve las fichas de otro", async () => {
    const a = await publishedHotel("Casa del Lago", "agent_a");
    const b = await publishedHotel("Hostería del Bosque", "agent_b");
    await ingest(callPayload("conv-a", "+5491122334455", "agent_a"));
    await ingest(callPayload("conv-b", "+5491122334455", "agent_b"));
    expect(await deps.db.select().from(contacts)).toHaveLength(2);
    const seenByA = await withTenant(deps.db, a.hotelId, (tx) => tx.select().from(contacts));
    expect(seenByA).toHaveLength(1);
    const [ofB] = await deps.db.select().from(contacts).where(eq(contacts.hotelId, b.hotelId));
    await expect(withTenant(deps.db, a.hotelId, (tx) => getContact(tx, a.hotelId, ofB!.id))).rejects.toThrow(/no encontrado/i);
  });

  it("vincula lo que ya existía antes del CRM", async () => {
    await publishedHotel();
    await ingest(callPayload("conv-old", "+5491122334455"));
    await deps.db.execute(sql`update calls set contact_id = null; update bookings set contact_id = null; delete from contacts`);
    expect(await backfillContacts(deps.db)).toBe(1);
    expect(await backfillContacts(deps.db)).toBe(0);
    const [call] = await deps.db.select().from(calls);
    expect(call?.contactId).toBeTruthy();
    expect(await deps.db.select().from(bookings)).toHaveLength(0);
  });

  it("la etapa avanza sola con la cotización y la reserva, y nunca retrocede", async () => {
    const fx = await publishedHotel();
    const ctx = await authenticateTool(deps, fx.toolToken);
    await ingest(callPayload("conv-stage", "+5491122334455"));
    const [c0] = await deps.db.select().from(contacts);
    expect(c0?.stage).toBe("new");

    const checkIn = addDays(localDay(new Date(), TZ), 30);
    const checkOut = addDays(checkIn, 2);
    await quoteTool(deps, { ...ctx, contactId: c0!.id }, { conversation_id: "conv-stage", check_in: checkIn, check_out: checkOut, adults: 2, children: 0 });
    expect((await deps.db.select().from(contacts))[0]?.stage).toBe("quoted");

    await bookingTool(deps, ctx, {
      conversation_id: "conv-stage",
      guest_name: "Laura",
      guest_phone: "11 2233 4455",
      check_in: checkIn,
      check_out: checkOut,
      adults: 2,
      children: 0,
      room_type: "Suite Lago",
    });
    expect((await deps.db.select().from(contacts))[0]?.stage).toBe("booked");

    // Otra cotización no la baja de "Reservó".
    await quoteTool(deps, { ...ctx, contactId: c0!.id }, { check_in: checkIn, check_out: checkOut, adults: 2, children: 0 });
    expect((await deps.db.select().from(contacts))[0]?.stage).toBe("booked");
  });

  it("el hotel cambia la etapa, etiqueta y asigna; la lista filtra por eso", async () => {
    const fx = await publishedHotel();
    await ingest(callPayload("conv-a", "+5491122334455"));
    await ingest(callPayload("conv-b", "+5491166667777"));
    const ana = await createUserFixture(deps.db, { email: "ana@hotel.example", name: "Ana" });
    await addMemberFixture(deps.db, ana.id, fx.hotelId, "reception");
    const outsider = await createUserFixture(deps.db, { email: "otro@example.com" });
    const [a, b] = await deps.db.select().from(contacts).orderBy(contacts.phone);

    const updated = await withTenant(deps.db, fx.hotelId, (tx) =>
      updateContact(tx, fx.hotelId, a!.id, { stage: "lost", tags: ["vip", "VIP", "grupo"], assignedTo: ana.id }, { userId: ana.id }),
    );
    expect(updated.stage).toBe("lost");
    expect(updated.tags).toEqual(["vip", "grupo"]);
    expect(updated.assignedTo).toEqual({ id: ana.id, name: "Ana" });
    await expect(
      withTenant(deps.db, fx.hotelId, (tx) => updateContact(tx, fx.hotelId, b!.id, { assignedTo: outsider.id }, { userId: ana.id })),
    ).rejects.toThrow(/equipo/);

    const list = (q: Parameters<typeof listContacts>[2]) => withTenant(deps.db, fx.hotelId, (tx) => listContacts(tx, fx.hotelId, q, ana.id));
    expect((await list({ stage: "lost", limit: 50 })).items.map((c) => c.id)).toEqual([a!.id]);
    expect((await list({ stage: "new", limit: 50 })).items.map((c) => c.id)).toEqual([b!.id]);
    expect((await list({ tag: "vip", limit: 50 })).items).toHaveLength(1);
    expect((await list({ assigned: "me", limit: 50 })).items.map((c) => c.id)).toEqual([a!.id]);

    const meta = await withTenant(deps.db, fx.hotelId, (tx) => getContactsMeta(tx, fx.hotelId));
    expect(meta.stages).toEqual({ new: 1, quoted: 0, booked: 0, lost: 1 });
    expect(meta.tags).toEqual(["grupo", "vip"]);
    expect(meta.assignees.map((x) => x.name)).toContain("Ana");
  });
});
