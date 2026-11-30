import type { ContactActivity, ContactDetail, ContactListItem, Paginated, UpdateContactInput } from "@cergo/contracts";
import { and, bookings, calls, contacts, desc, eq, handoffs, ilike, inArray, isNotNull, isNull, lt, or, sql, type Db, type DbOrTx, type Tx } from "@cergo/db";
import { audit } from "../audit";
import { toBookingItem } from "../bookings/service";
import { toCallItem } from "../calls/queries";
import { AppError } from "../errors";
import { listHandoffsForContact } from "../handoffs/service";
import { decodeCursor, encodeCursor } from "../pagination";
import { listConversationsForContact } from "../whatsapp/service";

// ---------------------------------------------------------------------------
// Teléfonos
// ---------------------------------------------------------------------------

/**
 * Lleva un teléfono a formato internacional (+5491122334455). Sin código de país, asume el del
 * hotel (Argentina por defecto). Devuelve null si no parece un teléfono.
 */
export function normalizePhone(raw: string | null | undefined, defaultCountryCode = "54"): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/^whatsapp:/i, "");
  let digits = trimmed.replace(/\D/g, "");
  if (!digits) return null;
  if (trimmed.startsWith("+")) {
    // ya viene con código de país
  } else if (digits.startsWith("00")) {
    digits = digits.slice(2);
  } else if (digits.startsWith("0")) {
    digits = defaultCountryCode + digits.slice(1);
  } else if (digits.length <= 10) {
    digits = defaultCountryCode + digits;
  }
  if (digits.length < 8 || digits.length > 15) return null;
  return `+${digits}`;
}

/**
 * Clave para reconocer al mismo huésped en todos los canales. WhatsApp escribe los celulares de
 * Argentina con un 9 después del 54 (+549...) y la telefonía muchas veces no; México hacía lo
 * mismo con un 1 (+521...). La clave saca ese dígito para que ambos caigan en la misma ficha.
 */
export function phoneKey(phone: string): string {
  if (/^\+549\d{10}$/.test(phone)) return `+54${phone.slice(4)}`;
  if (/^\+521\d{10}$/.test(phone)) return `+52${phone.slice(4)}`;
  return phone;
}

// ---------------------------------------------------------------------------
// Alta automática desde los canales
// ---------------------------------------------------------------------------

/**
 * Completa nombre y mail de una ficha que ya existe, sin pisar lo que estaba cargado.
 * Devuelve el mismo id para poder usarlo en línea.
 */
export async function fillContact(tx: DbOrTx, contactId: string, input: { name?: string | null; email?: string | null }): Promise<string> {
  const name = input.name?.trim() || null;
  const email = input.email?.trim().toLowerCase() || null;
  if (name || email) {
    await tx
      .update(contacts)
      .set({
        name: sql`coalesce(${contacts.name}, ${name})`,
        email: sql`coalesce(${contacts.email}, ${email})`,
      })
      .where(eq(contacts.id, contactId));
  }
  return contactId;
}

/** Lo que el huésped busca, anotado por el agente de WhatsApp. Lo más nuevo reemplaza a lo anterior. */
export async function recordContactInterest(
  tx: DbOrTx,
  contactId: string,
  input: { name?: string | null; email?: string | null; interest?: string | null },
): Promise<void> {
  await fillContact(tx, contactId, input);
  const interest = input.interest?.trim();
  if (interest) await tx.update(contacts).set({ interest: interest.slice(0, 1000), interestAt: new Date() }).where(eq(contacts.id, contactId));
}

/**
 * Busca o crea la ficha del huésped por su teléfono y devuelve su id (null si no hay teléfono
 * válido). Nunca pisa un nombre o mail que ya estaba cargado: el hotel puede haberlo corregido.
 */
export async function upsertContact(
  tx: DbOrTx,
  hotelId: string,
  input: { phone: string | null | undefined; name?: string | null; email?: string | null; seenAt?: Date },
): Promise<string | null> {
  const phone = normalizePhone(input.phone);
  if (!phone) return null;
  const seenAt = input.seenAt ?? new Date();
  const name = input.name?.trim() || null;
  const email = input.email?.trim().toLowerCase() || null;
  const [row] = await tx
    .insert(contacts)
    .values({ hotelId, phone, phoneKey: phoneKey(phone), name, email, firstSeenAt: seenAt, lastSeenAt: seenAt })
    .onConflictDoUpdate({
      target: [contacts.hotelId, contacts.phoneKey],
      set: {
        name: sql`coalesce(${contacts.name}, excluded.name)`,
        email: sql`coalesce(${contacts.email}, excluded.email)`,
        firstSeenAt: sql`least(${contacts.firstSeenAt}, excluded.first_seen_at)`,
        lastSeenAt: sql`greatest(${contacts.lastSeenAt}, excluded.last_seen_at)`,
      },
    })
    .returning({ id: contacts.id });
  return row?.id ?? null;
}

/**
 * Une al CRM lo que ya existía antes de las fichas (llamadas, reservas y pendientes con teléfono).
 * Es idempotente: solo toca filas sin ficha. Corre con el usuario dueño, después de las migraciones.
 */
export async function backfillContacts(db: Db): Promise<number> {
  let linked = 0;
  await db.transaction(async (tx) => {
    const callRows = await tx
      .select({ id: calls.id, hotelId: calls.hotelId, phone: calls.callerNumber, at: calls.startedAt })
      .from(calls)
      .where(and(isNull(calls.contactId), isNotNull(calls.callerNumber), eq(calls.isTest, false)));
    for (const r of callRows) {
      const contactId = await upsertContact(tx, r.hotelId, { phone: r.phone, seenAt: r.at });
      if (contactId) {
        await tx.update(calls).set({ contactId }).where(eq(calls.id, r.id));
        linked++;
      }
    }
    const bookingRows = await tx
      .select({ id: bookings.id, hotelId: bookings.hotelId, phone: bookings.guestPhone, name: bookings.guestName, email: bookings.guestEmail, at: bookings.createdAt })
      .from(bookings)
      .where(and(isNull(bookings.contactId), isNotNull(bookings.guestPhone)));
    for (const r of bookingRows) {
      const contactId = await upsertContact(tx, r.hotelId, { phone: r.phone, name: r.name, email: r.email, seenAt: r.at });
      if (contactId) {
        await tx.update(bookings).set({ contactId }).where(eq(bookings.id, r.id));
        linked++;
      }
    }
    const handoffRows = await tx
      .select({ id: handoffs.id, hotelId: handoffs.hotelId, phone: handoffs.guestPhone, name: handoffs.guestName, at: handoffs.createdAt })
      .from(handoffs)
      .where(and(isNull(handoffs.contactId), isNotNull(handoffs.guestPhone)));
    for (const r of handoffRows) {
      const contactId = await upsertContact(tx, r.hotelId, { phone: r.phone, name: r.name, seenAt: r.at });
      if (contactId) {
        await tx.update(handoffs).set({ contactId }).where(eq(handoffs.id, r.id));
        linked++;
      }
    }
  });
  return linked;
}

// ---------------------------------------------------------------------------
// Panel
// ---------------------------------------------------------------------------

type ContactRow = typeof contacts.$inferSelect;
type Counts = { calls: number; bookings: number; openHandoffs: number };

const toItem = (r: ContactRow, n: Counts | undefined): ContactListItem => ({
  id: r.id,
  name: r.name,
  phone: r.phone,
  email: r.email,
  interest: r.interest,
  interestAt: r.interestAt?.toISOString() ?? null,
  firstSeenAt: r.firstSeenAt.toISOString(),
  lastSeenAt: r.lastSeenAt.toISOString(),
  calls: n?.calls ?? 0,
  bookings: n?.bookings ?? 0,
  openHandoffs: n?.openHandoffs ?? 0,
});

async function countsFor(tx: DbOrTx, hotelId: string, ids: string[]): Promise<Map<string, Counts>> {
  const out = new Map<string, Counts>(ids.map((id) => [id, { calls: 0, bookings: 0, openHandoffs: 0 }]));
  if (!ids.length) return out;
  // En serie: dentro de una transacción todas las consultas van por la misma conexión.
  const c = await tx
    .select({ id: calls.contactId, n: sql<number>`count(*)::int` })
    .from(calls)
    .where(and(eq(calls.hotelId, hotelId), inArray(calls.contactId, ids)))
    .groupBy(calls.contactId);
  const b = await tx
    .select({ id: bookings.contactId, n: sql<number>`count(*)::int` })
    .from(bookings)
    .where(and(eq(bookings.hotelId, hotelId), inArray(bookings.contactId, ids), eq(bookings.kind, "booking")))
    .groupBy(bookings.contactId);
  const h = await tx
    .select({ id: handoffs.contactId, n: sql<number>`count(*)::int` })
    .from(handoffs)
    .where(and(eq(handoffs.hotelId, hotelId), inArray(handoffs.contactId, ids), inArray(handoffs.status, ["new", "in_progress"])))
    .groupBy(handoffs.contactId);
  for (const r of c) if (r.id) out.get(r.id)!.calls = r.n;
  for (const r of b) if (r.id) out.get(r.id)!.bookings = r.n;
  for (const r of h) if (r.id) out.get(r.id)!.openHandoffs = r.n;
  return out;
}

/** Minúsculas y sin acentos, para que "martin" encuentre a "Martín". */
const ACCENTED = "áàäâéèëêíìïîóòöôúùüûñç";
const PLAIN = "aaaaeeeeiiiioooouuuunc";
const fold = (s: string) => [...s.toLowerCase()].map((ch) => PLAIN[ACCENTED.indexOf(ch)] ?? ch).join("");
const foldSql = (col: typeof contacts.name) => sql`translate(lower(coalesce(${col}, '')), ${ACCENTED}, ${PLAIN})`;

/** Escapa los comodines de LIKE para buscar el texto tal cual. */
const likeEscape = (s: string) => s.replace(/[\\%_]/g, (m) => `\\${m}`);

export async function listContacts(
  tx: DbOrTx,
  hotelId: string,
  q: { q?: string; limit: number; cursor?: string },
): Promise<Paginated<ContactListItem>> {
  const conds = [eq(contacts.hotelId, hotelId)];
  if (q.q) {
    const text = `%${likeEscape(fold(q.q))}%`;
    const search = [sql`${foldSql(contacts.name)} like ${text}`, ilike(contacts.email, text)];
    const digits = q.q.replace(/\D/g, "");
    if (digits.length >= 3) {
      search.push(ilike(contacts.phone, `%${digits}%`));
      // Que "11 2233 4455" encuentre a +5491122334455 y a +541122334455.
      search.push(ilike(contacts.phoneKey, `%${digits.replace(/^549/, "54")}%`));
    }
    conds.push(or(...search)!);
  }
  const cur = decodeCursor(q.cursor);
  if (cur) conds.push(or(lt(contacts.lastSeenAt, cur.at), and(eq(contacts.lastSeenAt, cur.at), lt(contacts.id, cur.id)))!);
  const rows = await tx
    .select()
    .from(contacts)
    .where(and(...conds))
    .orderBy(desc(contacts.lastSeenAt), desc(contacts.id))
    .limit(q.limit + 1);
  const page = rows.slice(0, q.limit);
  const counts = await countsFor(tx, hotelId, page.map((r) => r.id));
  const last = rows.length > q.limit ? rows[q.limit - 1] : undefined;
  return { items: page.map((r) => toItem(r, counts.get(r.id))), nextCursor: last ? encodeCursor(last.lastSeenAt, last.id) : null };
}

export async function getContact(tx: DbOrTx, hotelId: string, id: string): Promise<ContactDetail> {
  const [row] = await tx.select().from(contacts).where(and(eq(contacts.id, id), eq(contacts.hotelId, hotelId))).limit(1);
  if (!row) throw new AppError("not_found", "Contacto no encontrado");
  const callRows = await tx.select().from(calls).where(and(eq(calls.hotelId, hotelId), eq(calls.contactId, id))).orderBy(desc(calls.startedAt)).limit(100);
  const bookingRows = await tx.select().from(bookings).where(and(eq(bookings.hotelId, hotelId), eq(bookings.contactId, id))).orderBy(desc(bookings.createdAt)).limit(100);
  const handoffItems = await listHandoffsForContact(tx, hotelId, id, 100);
  const convItems = await listConversationsForContact(tx, hotelId, id);
  const counts = await countsFor(tx, hotelId, [id]);
  const activity: ContactActivity[] = [
    ...callRows.map((r) => ({ type: "call" as const, at: r.startedAt.toISOString(), call: toCallItem(r) })),
    ...bookingRows.map((r) => ({ type: "booking" as const, at: r.createdAt.toISOString(), booking: toBookingItem(r) })),
    ...handoffItems.map((h) => ({ type: "handoff" as const, at: h.createdAt, handoff: h })),
    ...convItems.map((c) => ({ type: "conversation" as const, at: c.lastMessageAt, conversation: c })),
  ].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  return { ...toItem(row, counts.get(id)), notes: row.notes, activity };
}

export async function updateContact(
  tx: Tx,
  hotelId: string,
  id: string,
  input: UpdateContactInput,
  actor: { userId: string; ip?: string | null; viaStaff?: boolean },
): Promise<ContactDetail> {
  const [before] = await tx.select().from(contacts).where(and(eq(contacts.id, id), eq(contacts.hotelId, hotelId))).limit(1);
  if (!before) throw new AppError("not_found", "Contacto no encontrado");
  const set = {
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.email !== undefined ? { email: input.email?.toLowerCase() ?? null } : {}),
    ...(input.notes !== undefined ? { notes: input.notes } : {}),
  };
  if (Object.keys(set).length) {
    await tx.update(contacts).set(set).where(eq(contacts.id, id));
    await audit(tx, {
      organizationId: hotelId,
      actorUserId: actor.userId,
      action: "contact.update",
      targetType: "contact",
      targetId: id,
      before: { name: before.name, email: before.email, notes: before.notes },
      after: set,
      ip: actor.ip,
      viaStaff: actor.viaStaff,
    });
  }
  return getContact(tx, hotelId, id);
}
