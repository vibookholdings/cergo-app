import type {
  ConversationDetail,
  ConversationListItem,
  MessageItem,
  MessageStatus,
  Paginated,
  WhatsappAccountInfo,
} from "@cergo/contracts";
import {
  alias,
  and,
  contacts,
  conversations,
  desc,
  eq,
  gt,
  ilike,
  isNull,
  lt,
  messages,
  or,
  sql,
  users,
  webhookEvents,
  whatsappAccounts,
  withTenant,
  type DbOrTx,
  type Tx,
} from "@cergo/db";
import { IntegrationError } from "@cergo/integrations";
import { audit } from "../audit";
import { upsertContact } from "../contacts/service";
import { decryptSecret, encryptSecret, sha256 } from "../crypto";
import type { Deps } from "../deps";
import { AppError } from "../errors";
import { decodeCursor, encodeCursor } from "../pagination";
import { enqueue } from "../queue/queue";
import { messageMedia, messageText, parseWaMessage, parseWaStatus, typeLabels, waWebhookSchema, type WaMessage } from "./webhook";

/** Cuánto queda pausado el agente después de que alguien del hotel escribe en un chat. */
export const HUMAN_TAKEOVER_MS = 2 * 60 * 60 * 1000;
/** Ventana de Meta para escribir texto libre después del último mensaje del huésped. */
export const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Espera antes de que conteste el agente: junta los mensajes que el huésped manda de a varios. */
export const AGENT_REPLY_DELAY_MS = 4000;

const preview = (text: string | null, type: string) => (text ? text.slice(0, 140) : (typeLabels[type] ?? "Mensaje"));
const tsDate = (unixSecs: string) => {
  const n = Number(unixSecs);
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000) : new Date();
};

export function windowOpenUntil(lastInboundAt: Date | null): Date | null {
  return lastInboundAt ? new Date(lastInboundAt.getTime() + SERVICE_WINDOW_MS) : null;
}

/** ¿El agente puede contestar en este chat ahora? (modo agente, o la pausa por toma de control ya venció) */
export function isBotActive(conv: { mode: "bot" | "human"; botPausedUntil: Date | null }, now = new Date()): boolean {
  return conv.mode === "bot" || (conv.botPausedUntil !== null && conv.botPausedUntil <= now);
}

// ---------------------------------------------------------------------------
// Webhook de Meta
// ---------------------------------------------------------------------------

/** Guarda el evento crudo (idempotente por contenido) y encola su procesamiento. */
export async function receiveWhatsappWebhook(
  deps: Deps,
  rawBody: string,
): Promise<{ accepted: boolean; duplicate: boolean; eventId?: string }> {
  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return { accepted: false, duplicate: false };
  }
  const parsed = waWebhookSchema.safeParse(payload);
  if (!parsed.success) return { accepted: false, duplicate: false };
  const fields = [...new Set(parsed.data.entry.flatMap((e) => e.changes.map((c) => c.field)))].join(",");
  return deps.db.transaction(async (tx) => {
    const inserted = await tx
      .insert(webhookEvents)
      .values({ source: "whatsapp", externalId: sha256(rawBody), eventType: fields || "unknown", payload: parsed.data })
      .onConflictDoNothing()
      .returning({ id: webhookEvents.id });
    const row = inserted[0];
    if (!row) return { accepted: true, duplicate: true };
    await enqueue(tx, { queue: "whatsapp.process", payload: { eventId: row.id }, dedupeKey: `whatsapp:${row.id}` });
    return { accepted: true, duplicate: false, eventId: row.id };
  });
}

type AccountRow = typeof whatsappAccounts.$inferSelect;
type Ingested = { hotelId: string; conversationId: string; messageId: string; direction: "in" | "out" };

/** Trabajo `whatsapp.process`. Reprocesar el mismo evento no duplica nada (los mensajes son únicos por id de Meta). */
export async function processWhatsappEvent(deps: Deps, eventId: string): Promise<Ingested[]> {
  const [event] = await deps.db.select().from(webhookEvents).where(eq(webhookEvents.id, eventId)).limit(1);
  if (!event || event.processedAt) return [];
  const parsed = waWebhookSchema.safeParse(event.payload);
  if (!parsed.success) {
    await deps.db.update(webhookEvents).set({ error: "Payload inválido", processedAt: new Date() }).where(eq(webhookEvents.id, eventId));
    return [];
  }
  const ingested: Ingested[] = [];
  const unknownNumbers = new Set<string>();
  for (const entry of parsed.data.entry) {
    for (const change of entry.changes) {
      const phoneNumberId = change.value.metadata?.phone_number_id;
      if (!phoneNumberId) continue;
      const [account] = await deps.db.select().from(whatsappAccounts).where(eq(whatsappAccounts.phoneNumberId, phoneNumberId)).limit(1);
      if (!account) {
        unknownNumbers.add(phoneNumberId);
        continue;
      }
      const names = new Map((change.value.contacts ?? []).map((c) => [c.wa_id, c.profile?.name ?? null]));
      if (change.field === "messages") {
        for (const raw of change.value.messages ?? []) {
          const m = parseWaMessage(raw);
          if (!m) continue;
          const r = await ingestMessage(deps, account, m, { direction: "in", guest: m.from, guestName: names.get(m.from) ?? null });
          if (r) ingested.push(r);
        }
        for (const raw of change.value.statuses ?? []) {
          const st = parseWaStatus(raw);
          if (st) await applyStatus(deps, account, st);
        }
      } else if (change.field === "smb_message_echoes") {
        // Lo que el hotel escribió desde la app WhatsApp Business del celular (coexistencia).
        for (const raw of change.value.message_echoes ?? []) {
          const m = parseWaMessage(raw);
          if (!m?.to) continue;
          const r = await ingestMessage(deps, account, m, { direction: "out", guest: m.to, guestName: null });
          if (r) ingested.push(r);
        }
      }
    }
  }
  await deps.db
    .update(webhookEvents)
    .set({ processedAt: new Date(), error: unknownNumbers.size ? `Número sin hotel: ${[...unknownNumbers].join(", ")}` : null })
    .where(eq(webhookEvents.id, eventId));
  return ingested;
}

async function ingestMessage(
  deps: Deps,
  account: AccountRow,
  m: WaMessage,
  opts: { direction: "in" | "out"; guest: string; guestName: string | null },
): Promise<Ingested | null> {
  if (m.type === "reaction" || m.type === "unsupported" || m.type === "system") return null;
  const sentAt = tsDate(m.timestamp);
  return withTenant(deps.db, account.hotelId, async (tx) => {
    const contactId = await upsertContact(tx, account.hotelId, { phone: `+${opts.guest.replace(/\D/g, "")}`, name: opts.guestName, seenAt: sentAt });
    if (!contactId) return null;
    const conv = await upsertConversation(tx, account.hotelId, contactId);
    const text = messageText(m);
    const [msg] = await tx
      .insert(messages)
      .values({
        conversationId: conv.id,
        hotelId: account.hotelId,
        direction: opts.direction,
        author: opts.direction === "in" ? "guest" : "hotel_app",
        externalId: m.id,
        type: m.type,
        text,
        media: messageMedia(m),
        status: opts.direction === "in" ? "received" : "sent",
        sentAt,
      })
      .onConflictDoNothing()
      .returning({ id: messages.id });
    if (!msg) return null; // ya lo teníamos
    const lastAt = sql`greatest(${conversations.lastMessageAt}, ${sentAt.toISOString()}::timestamptz)`;
    if (opts.direction === "in") {
      await tx
        .update(conversations)
        .set({
          lastMessageAt: lastAt,
          lastInboundAt: sql`greatest(coalesce(${conversations.lastInboundAt}, 'epoch'::timestamptz), ${sentAt.toISOString()}::timestamptz)`,
          lastPreview: preview(text, m.type),
          unread: sql`${conversations.unread} + 1`,
          status: "open",
        })
        .where(eq(conversations.id, conv.id));
      // El agente decide en el worker si contesta (modo, pausa, configuración).
      await enqueue(tx, {
        queue: "whatsapp.agent_reply",
        hotelId: account.hotelId,
        payload: { messageId: msg.id },
        runAt: new Date(Date.now() + AGENT_REPLY_DELAY_MS),
        dedupeKey: `whatsapp.agent_reply:${msg.id}`,
        maxAttempts: 3,
      });
    } else {
      // Alguien del hotel contestó desde el celular: el agente se corre por un rato.
      const recent = Date.now() - sentAt.getTime() < 15 * 60 * 1000;
      await tx
        .update(conversations)
        .set({
          lastMessageAt: lastAt,
          lastPreview: preview(text, m.type),
          ...(recent ? { mode: "human" as const, botPausedUntil: new Date(Date.now() + HUMAN_TAKEOVER_MS) } : {}),
        })
        .where(eq(conversations.id, conv.id));
    }
    return { hotelId: account.hotelId, conversationId: conv.id, messageId: msg.id, direction: opts.direction };
  });
}

async function upsertConversation(tx: Tx, hotelId: string, contactId: string) {
  const [row] = await tx
    .insert(conversations)
    .values({ hotelId, contactId, channel: "whatsapp" })
    .onConflictDoUpdate({ target: [conversations.hotelId, conversations.contactId, conversations.channel], set: { updatedAt: new Date() } })
    .returning();
  if (!row) throw new Error("No se pudo crear la conversación");
  return row;
}

const statusRank: Record<MessageStatus, number> = { received: 0, queued: 0, sent: 1, delivered: 2, read: 3, failed: 4 };

async function applyStatus(deps: Deps, account: AccountRow, st: NonNullable<ReturnType<typeof parseWaStatus>>) {
  const next = (["sent", "delivered", "read", "failed"] as const).find((s) => s === st.status);
  if (!next) return;
  await withTenant(deps.db, account.hotelId, async (tx) => {
    const [msg] = await tx.select({ id: messages.id, status: messages.status }).from(messages).where(eq(messages.externalId, st.id)).limit(1);
    if (!msg || statusRank[next] <= statusRank[msg.status]) return;
    const err = st.errors?.[0];
    await tx
      .update(messages)
      .set({ status: next, error: next === "failed" ? (err?.message ?? err?.title ?? "Meta no pudo entregar el mensaje") : null })
      .where(eq(messages.id, msg.id));
  });
}

// ---------------------------------------------------------------------------
// Conexión del número del hotel (Embedded Signup)
// ---------------------------------------------------------------------------

export async function getWhatsappAccount(tx: DbOrTx, deps: Pick<Deps, "config">, hotelId: string): Promise<WhatsappAccountInfo> {
  const cfg = deps.config.whatsapp;
  const [row] = await tx
    .select({
      displayPhone: whatsappAccounts.displayPhone,
      verifiedName: whatsappAccounts.verifiedName,
      coexistence: whatsappAccounts.coexistence,
      status: whatsappAccounts.status,
      lastError: whatsappAccounts.lastError,
      connectedAt: whatsappAccounts.connectedAt,
    })
    .from(whatsappAccounts)
    .where(eq(whatsappAccounts.hotelId, hotelId))
    .limit(1);
  return {
    available: Boolean(cfg),
    signup: cfg ? { appId: cfg.appId, configId: cfg.configId, graphVersion: cfg.graphVersion } : null,
    account: row ? { ...row, connectedAt: row.connectedAt.toISOString() } : null,
  };
}

/**
 * Termina el Embedded Signup: canjea el código, suscribe la app de CERGO a los webhooks del
 * número y lo guarda. Con coexistencia, además pide a Meta los contactos y el historial del celular.
 */
export async function connectWhatsapp(
  deps: Deps,
  hotelId: string,
  input: { code: string; wabaId: string; phoneNumberId: string },
  actor: { userId: string; ip?: string | null; viaStaff?: boolean },
): Promise<WhatsappAccountInfo> {
  if (!deps.config.whatsapp || !deps.whatsappCloud.configured) throw new AppError("unavailable", "WhatsApp todavía no está habilitado en CERGO");
  const [taken] = await deps.db
    .select({ hotelId: whatsappAccounts.hotelId })
    .from(whatsappAccounts)
    .where(eq(whatsappAccounts.phoneNumberId, input.phoneNumberId))
    .limit(1);
  if (taken && taken.hotelId !== hotelId) throw new AppError("conflict", "Ese número ya está conectado a otro hotel en CERGO");

  let token: string;
  let info: Awaited<ReturnType<Deps["whatsappCloud"]["getPhoneNumber"]>>;
  try {
    token = await deps.whatsappCloud.exchangeCode(input.code);
    await deps.whatsappCloud.subscribeApp(input.wabaId, token);
    info = await deps.whatsappCloud.getPhoneNumber(input.phoneNumberId, token);
  } catch (err) {
    deps.log.warn({ err, hotelId }, "Falló la conexión de WhatsApp");
    throw new AppError("bad_request", "Meta no aceptó la conexión. Probá de nuevo; si sigue fallando, escribinos.");
  }
  // El Embedded Signup de CERGO está configurado con coexistencia: el hotel sigue con su app.
  const coexistence = true;
  try {
    await deps.whatsappCloud.requestAppSync(input.phoneNumberId, token);
  } catch (err) {
    // No es grave: sin esto el panel arranca sin el historial previo del celular.
    deps.log.warn({ err, hotelId }, "No se pudo pedir la sincronización de la app de WhatsApp");
  }
  const values = {
    hotelId,
    wabaId: input.wabaId,
    phoneNumberId: input.phoneNumberId,
    displayPhone: info.displayPhone,
    verifiedName: info.verifiedName,
    coexistence,
    accessTokenEnc: encryptSecret(token, deps.config.authSecret),
    status: "connected" as const,
    lastError: null,
    connectedBy: actor.userId,
    connectedAt: new Date(),
  };
  await deps.db.insert(whatsappAccounts).values(values).onConflictDoUpdate({ target: whatsappAccounts.hotelId, set: values });
  return withTenant(deps.db, hotelId, async (tx) => {
    await audit(tx, {
      organizationId: hotelId,
      actorUserId: actor.userId,
      action: "whatsapp.connect",
      targetType: "whatsapp_account",
      targetId: input.phoneNumberId,
      after: { displayPhone: info.displayPhone, wabaId: input.wabaId },
      ip: actor.ip,
      viaStaff: actor.viaStaff,
    });
    return getWhatsappAccount(tx, deps, hotelId);
  });
}

export async function disconnectWhatsapp(
  deps: Deps,
  hotelId: string,
  actor: { userId: string; ip?: string | null; viaStaff?: boolean },
): Promise<WhatsappAccountInfo> {
  return withTenant(deps.db, hotelId, async (tx) => {
    await tx.update(whatsappAccounts).set({ status: "disconnected" }).where(eq(whatsappAccounts.hotelId, hotelId));
    await audit(tx, { organizationId: hotelId, actorUserId: actor.userId, action: "whatsapp.disconnect", targetType: "whatsapp_account", ip: actor.ip, viaStaff: actor.viaStaff });
    return getWhatsappAccount(tx, deps, hotelId);
  });
}

// ---------------------------------------------------------------------------
// Bandeja de chats
// ---------------------------------------------------------------------------

const assignee = alias(users, "conv_assignee");
const author = alias(users, "msg_author");

const convSelect = {
  conv: conversations,
  contactName: contacts.name,
  contactPhone: contacts.phone,
  assigneeName: assignee.name,
  assigneeEmail: assignee.email,
};
type ConvRow = {
  conv: typeof conversations.$inferSelect;
  contactName: string | null;
  contactPhone: string | null;
  assigneeName: string | null;
  assigneeEmail: string | null;
};

export const toConversationItem = (r: ConvRow): ConversationListItem => ({
  id: r.conv.id,
  channel: "whatsapp",
  contact: { id: r.conv.contactId, name: r.contactName, phone: r.contactPhone },
  status: r.conv.status,
  mode: isBotActive(r.conv) ? "bot" : "human",
  botPausedUntil: isBotActive(r.conv) ? null : (r.conv.botPausedUntil?.toISOString() ?? null),
  assignedTo: r.conv.assignedTo ? { id: r.conv.assignedTo, name: r.assigneeName || r.assigneeEmail || "" } : null,
  lastMessageAt: r.conv.lastMessageAt.toISOString(),
  lastPreview: r.conv.lastPreview,
  unread: r.conv.unread,
  windowOpenUntil: windowOpenUntil(r.conv.lastInboundAt)?.toISOString() ?? null,
});

const convQuery = (tx: DbOrTx) =>
  tx
    .select(convSelect)
    .from(conversations)
    .innerJoin(contacts, eq(contacts.id, conversations.contactId))
    .leftJoin(assignee, eq(assignee.id, conversations.assignedTo));

export async function listConversations(
  tx: DbOrTx,
  hotelId: string,
  userId: string,
  q: { status: "open" | "closed" | "all"; filter: "all" | "mine" | "human" | "unread"; q?: string; limit: number; cursor?: string },
): Promise<Paginated<ConversationListItem>> {
  const conds = [eq(conversations.hotelId, hotelId)];
  if (q.status !== "all") conds.push(eq(conversations.status, q.status));
  if (q.filter === "mine") conds.push(eq(conversations.assignedTo, userId));
  if (q.filter === "unread") conds.push(gt(conversations.unread, 0));
  if (q.filter === "human") {
    conds.push(and(eq(conversations.mode, "human"), or(isNull(conversations.botPausedUntil), gt(conversations.botPausedUntil, new Date())))!);
  }
  if (q.q) {
    const like = `%${q.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    const digits = q.q.replace(/\D/g, "");
    conds.push(
      or(
        ilike(contacts.name, like),
        ...(digits.length >= 3 ? [ilike(contacts.phone, `%${digits}%`)] : []),
        sql`exists (select 1 from ${messages} m where m.conversation_id = ${conversations.id} and to_tsvector('simple', coalesce(m.text, '')) @@ plainto_tsquery('simple', ${q.q}))`,
      )!,
    );
  }
  const cur = decodeCursor(q.cursor);
  if (cur) conds.push(or(lt(conversations.lastMessageAt, cur.at), and(eq(conversations.lastMessageAt, cur.at), lt(conversations.id, cur.id)))!);
  const rows = await convQuery(tx)
    .where(and(...conds))
    .orderBy(desc(conversations.lastMessageAt), desc(conversations.id))
    .limit(q.limit + 1);
  const last = rows.length > q.limit ? rows[q.limit - 1] : undefined;
  return { items: rows.slice(0, q.limit).map(toConversationItem), nextCursor: last ? encodeCursor(last.conv.lastMessageAt, last.conv.id) : null };
}

const authorLabels = { guest: null, agent: "Agente CERGO", hotel_app: "Desde el celular del hotel", system: "CERGO" } as const;

export async function getConversation(tx: DbOrTx, hotelId: string, id: string, limit = 200): Promise<ConversationDetail> {
  const [row] = await convQuery(tx)
    .where(and(eq(conversations.id, id), eq(conversations.hotelId, hotelId)))
    .limit(1);
  if (!row) throw new AppError("not_found", "Conversación no encontrada");
  const msgs = await tx
    .select({ m: messages, authorName: author.name, authorEmail: author.email })
    .from(messages)
    .leftJoin(author, eq(author.id, messages.authorUserId))
    .where(eq(messages.conversationId, id))
    .orderBy(desc(messages.sentAt), desc(messages.createdAt))
    .limit(limit);
  const items: MessageItem[] = msgs.reverse().map(({ m, authorName, authorEmail }) => ({
    id: m.id,
    direction: m.direction,
    author: m.author,
    authorName: m.author === "staff" ? authorName || authorEmail || "Equipo del hotel" : authorLabels[m.author],
    type: m.type,
    text: m.text,
    media: m.media ? { mimeType: m.media.mimeType, caption: m.media.caption, filename: m.media.filename } : null,
    status: m.status,
    error: m.error,
    sentAt: m.sentAt.toISOString(),
  }));
  return { ...toConversationItem(row), messages: items };
}

export async function listConversationsForContact(tx: DbOrTx, hotelId: string, contactId: string): Promise<ConversationListItem[]> {
  const rows = await convQuery(tx)
    .where(and(eq(conversations.hotelId, hotelId), eq(conversations.contactId, contactId)))
    .orderBy(desc(conversations.lastMessageAt));
  return rows.map(toConversationItem);
}

export async function markConversationRead(tx: Tx, hotelId: string, id: string): Promise<void> {
  await tx.update(conversations).set({ unread: 0 }).where(and(eq(conversations.id, id), eq(conversations.hotelId, hotelId)));
}

type Actor = { userId: string; ip?: string | null; viaStaff?: boolean };

/** Alguien del hotel contesta desde el panel: el mensaje sale por la cola y el agente se pausa en este chat. */
export async function sendStaffMessage(tx: Tx, hotelId: string, id: string, text: string, actor: Actor): Promise<ConversationDetail> {
  const [conv] = await tx.select().from(conversations).where(and(eq(conversations.id, id), eq(conversations.hotelId, hotelId))).limit(1);
  if (!conv) throw new AppError("not_found", "Conversación no encontrada");
  const until = windowOpenUntil(conv.lastInboundAt);
  if (!until || until < new Date()) {
    throw new AppError(
      "conflict",
      "Pasaron más de 24 horas desde el último mensaje del huésped: WhatsApp solo deja escribirle con una plantilla aprobada.",
    );
  }
  const now = new Date();
  const [msg] = await tx
    .insert(messages)
    .values({ conversationId: id, hotelId, direction: "out", author: "staff", authorUserId: actor.userId, type: "text", text, status: "queued", sentAt: now })
    .returning({ id: messages.id });
  await tx
    .update(conversations)
    .set({
      mode: "human",
      // Si alguien lo había pausado a mano (sin vencimiento), queda así; si no, se extiende la pausa.
      botPausedUntil: conv.mode === "human" && conv.botPausedUntil === null ? null : new Date(now.getTime() + HUMAN_TAKEOVER_MS),
      assignedTo: conv.assignedTo ?? actor.userId,
      lastMessageAt: now,
      lastPreview: preview(text, "text"),
      unread: 0,
      status: "open",
    })
    .where(eq(conversations.id, id));
  await enqueue(tx, { queue: "whatsapp.send", hotelId, payload: { messageId: msg!.id }, dedupeKey: `whatsapp.send:${msg!.id}`, maxAttempts: 5 });
  return getConversation(tx, hotelId, id);
}

export async function updateConversation(
  tx: Tx,
  hotelId: string,
  id: string,
  input: { status?: "open" | "closed"; mode?: "bot" | "human"; assignedTo?: string | null },
  actor: Actor,
): Promise<ConversationDetail> {
  const [before] = await tx.select().from(conversations).where(and(eq(conversations.id, id), eq(conversations.hotelId, hotelId))).limit(1);
  if (!before) throw new AppError("not_found", "Conversación no encontrada");
  const set = {
    ...(input.status ? { status: input.status } : {}),
    // "human" desde el panel = pausa sin vencimiento, hasta que alguien lo devuelva.
    ...(input.mode ? { mode: input.mode, botPausedUntil: null } : {}),
    ...(input.assignedTo !== undefined ? { assignedTo: input.assignedTo } : {}),
  };
  if (Object.keys(set).length) {
    await tx.update(conversations).set(set).where(eq(conversations.id, id));
    await audit(tx, {
      organizationId: hotelId,
      actorUserId: actor.userId,
      action: "conversation.update",
      targetType: "conversation",
      targetId: id,
      before: { status: before.status, mode: before.mode, assignedTo: before.assignedTo },
      after: set,
      ip: actor.ip,
      viaStaff: actor.viaStaff,
    });
  }
  return getConversation(tx, hotelId, id);
}

// ---------------------------------------------------------------------------
// Envío (worker)
// ---------------------------------------------------------------------------

/** Trabajo `whatsapp.send`: manda un mensaje en cola por el número del hotel. */
export async function sendQueuedMessage(deps: Deps, messageId: string): Promise<void> {
  const [row] = await deps.db
    .select({ m: messages, phone: contacts.phone, account: whatsappAccounts })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .innerJoin(contacts, eq(contacts.id, conversations.contactId))
    .leftJoin(whatsappAccounts, eq(whatsappAccounts.hotelId, messages.hotelId))
    .where(eq(messages.id, messageId))
    .limit(1);
  if (!row || row.m.status !== "queued") return;
  const fail = (error: string) => deps.db.update(messages).set({ status: "failed", error }).where(eq(messages.id, messageId));
  if (!row.account || row.account.status !== "connected") return void (await fail("El WhatsApp del hotel no está conectado"));
  if (!row.phone || !row.m.text) return void (await fail("Falta el teléfono o el texto"));
  const token = decryptSecret(row.account.accessTokenEnc, deps.config.authSecret);
  try {
    const sent = await deps.whatsappCloud.send(row.account.phoneNumberId, token, row.phone, { type: "text", body: row.m.text });
    await deps.db.update(messages).set({ status: "sent", externalId: sent.id, error: null }).where(eq(messages.id, messageId));
  } catch (err) {
    if (err instanceof IntegrationError && !err.retryable) {
      await fail(err.message.slice(0, 300));
      return;
    }
    throw err;
  }
}

/** Cuando `whatsapp.send` agota los reintentos. */
export async function markMessageFailed(deps: Deps, messageId: string, error: string): Promise<void> {
  await deps.db
    .update(messages)
    .set({ status: "failed", error: error.slice(0, 300) })
    .where(and(eq(messages.id, messageId), eq(messages.status, "queued")));
}
