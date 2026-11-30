import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigserial,
  boolean,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * Esquema de CERGO.
 *
 * Regla de multi-hotel: toda tabla con datos de un hotel lleva `hotel_id` (u `organization_id`)
 * y tiene Row Level Security (ver la migración `0001_rls.sql`). El código de negocio accede a
 * esas tablas con `withTenant()`, que fija el hotel en la transacción y cambia al rol
 * `cergo_app`, así PostgreSQL filtra aunque una consulta se olvide del `where hotel_id = ...`.
 */

const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () =>
  timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date());

// ---------------------------------------------------------------------------
// Enums
// ---------------------------------------------------------------------------

export const orgKind = pgEnum("org_kind", ["hotel", "group"]);
export const orgStatus = pgEnum("org_status", ["trial", "active", "paused", "cancelled"]);
export const memberRole = pgEnum("member_role", [
  "owner",
  "reception",
  "sales",
  "readonly",
  "group_admin",
]);
export const tokenPurpose = pgEnum("token_purpose", ["magic_link", "invite", "password_reset"]);
export const lineProvider = pgEnum("line_provider", ["twilio", "sip", "other"]);
export const forwardingMode = pgEnum("forwarding_mode", ["no_answer", "after_hours", "always"]);
export const versionStatus = pgEnum("version_status", [
  "draft",
  "publishing",
  "published",
  "archived",
  "failed",
]);
export const callStatus = pgEnum("call_status", ["completed", "failed"]);
export const callReason = pgEnum("call_reason", [
  "reservation",
  "inquiry",
  "change",
  "complaint",
  "other",
]);
export const callOutcome = pgEnum("call_outcome", [
  "resolved",
  "quote",
  "booking",
  "handed_off",
  "unresolved",
  "failed",
]);
export const handoffStatus = pgEnum("handoff_status", ["new", "in_progress", "resolved"]);
export const handoffUrgency = pgEnum("handoff_urgency", ["normal", "high", "emergency"]);
export const bookingKind = pgEnum("booking_kind", ["quote", "booking"]);
export const bookingStatus = pgEnum("booking_status", [
  "quoted",
  "pending",
  "confirmed",
  "paid",
  "lost",
  "cancelled",
]);
export const waAccountStatus = pgEnum("wa_account_status", ["connected", "disconnected", "error"]);
export const conversationStatus = pgEnum("conversation_status", ["open", "closed"]);
export const conversationMode = pgEnum("conversation_mode", ["bot", "human"]);
export const messageDirection = pgEnum("message_direction", ["in", "out"]);
export const messageAuthor = pgEnum("message_author", ["guest", "agent", "staff", "hotel_app", "system"]);
export const messageStatus = pgEnum("message_status", ["received", "queued", "sent", "delivered", "read", "failed"]);
/** Etapa comercial del huésped: avanza sola con cotizaciones y reservas; el hotel la corrige a mano. */
export const leadStage = pgEnum("lead_stage", ["new", "quoted", "booked", "lost"]);
export const jobStatus = pgEnum("job_status", ["queued", "running", "done", "failed"]);

// ---------------------------------------------------------------------------
// Tipos de columnas JSON
// ---------------------------------------------------------------------------

export type TimeRange = { from: string; to: string };
/** Horario semanal: 0 = domingo ... 6 = sábado. Vacío = cerrado ese día. */
export type WeeklySchedule = Record<"0" | "1" | "2" | "3" | "4" | "5" | "6", TimeRange[]>;

export type HotelSettings = {
  notifyEmails?: string[];
  notifyWhatsapp?: string | null;
  retentionMonths?: number;
  receptionHours?: WeeklySchedule | null;
  allowNonOwnersToDraft?: boolean;
};

// ---------------------------------------------------------------------------
// Organizaciones, usuarios y acceso
// ---------------------------------------------------------------------------

export const organizations = pgTable(
  "organizations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    kind: orgKind("kind").notNull().default("hotel"),
    parentId: uuid("parent_id").references((): AnyPgColumn => organizations.id, {
      onDelete: "set null",
    }),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    city: text("city"),
    timezone: text("timezone").notNull().default("America/Argentina/Buenos_Aires"),
    status: orgStatus("status").notNull().default("active"),
    plan: text("plan").notNull().default("esencial"),
    monthlyMinutes: integer("monthly_minutes").notNull().default(400),
    settings: jsonb("settings").$type<HotelSettings>().notNull().default({}),
    features: jsonb("features").$type<Record<string, boolean>>().notNull().default({}),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("organizations_slug_key").on(t.slug), index("organizations_parent_idx").on(t.parentId)],
);

export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    email: text("email").notNull(),
    name: text("name").notNull().default(""),
    passwordHash: text("password_hash"),
    isStaff: boolean("is_staff").notNull().default(false),
    totpSecret: text("totp_secret"),
    totpEnabled: boolean("totp_enabled").notNull().default(false),
    backupCodes: jsonb("backup_codes").$type<string[]>().notNull().default([]),
    lastLoginAt: timestamp("last_login_at", { withTimezone: true }),
    disabledAt: timestamp("disabled_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("users_email_key").on(t.email)],
);

export const sessions = pgTable(
  "sessions",
  {
    /** sha256 del token de la cookie: el token en sí nunca se guarda. */
    id: text("id").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    mfaVerified: boolean("mfa_verified").notNull().default(false),
    ip: text("ip"),
    userAgent: text("user_agent"),
    createdAt: createdAt(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("sessions_user_idx").on(t.userId)],
);

export const authTokens = pgTable(
  "auth_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tokenHash: text("token_hash").notNull(),
    purpose: tokenPurpose("purpose").notNull(),
    email: text("email").notNull(),
    userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
    organizationId: uuid("organization_id").references(() => organizations.id, {
      onDelete: "cascade",
    }),
    role: memberRole("role"),
    invitedBy: uuid("invited_by").references(() => users.id, { onDelete: "set null" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("auth_tokens_hash_key").on(t.tokenHash),
    index("auth_tokens_org_idx").on(t.organizationId),
  ],
);

export const memberships = pgTable(
  "memberships",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    role: memberRole("role").notNull(),
    notifyByEmail: boolean("notify_by_email").notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("memberships_user_org_key").on(t.userId, t.organizationId),
    index("memberships_org_idx").on(t.organizationId),
  ],
);

// ---------------------------------------------------------------------------
// Telefonía y agente
// ---------------------------------------------------------------------------

export const phoneLines = pgTable(
  "phone_lines",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    hotelId: uuid("hotel_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    number: text("number").notNull(),
    provider: lineProvider("provider").notNull().default("twilio"),
    forwarding: forwardingMode("forwarding").notNull().default("no_answer"),
    active: boolean("active").notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("phone_lines_number_key").on(t.number), index("phone_lines_hotel_idx").on(t.hotelId)],
);

export const agents = pgTable(
  "agents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    hotelId: uuid("hotel_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull().default("Agente de recepción"),
    elevenlabsAgentId: text("elevenlabs_agent_id"),
    elevenlabsTestAgentId: text("elevenlabs_test_agent_id"),
    /** sha256 del token con el que el agente llama a las server tools. */
    toolTokenHash: text("tool_token_hash"),
    toolTokenHint: text("tool_token_hint"),
    publishedVersionId: uuid("published_version_id"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("agents_hotel_idx").on(t.hotelId),
    uniqueIndex("agents_elevenlabs_key").on(t.elevenlabsAgentId),
    uniqueIndex("agents_tool_token_key").on(t.toolTokenHash),
  ],
);

export const agentConfigVersions = pgTable(
  "agent_config_versions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    hotelId: uuid("hotel_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    status: versionStatus("status").notNull().default("draft"),
    /** Capa del hotel (ver `AgentConfig` en @cergo/contracts). */
    config: jsonb("config").$type<Record<string, unknown>>().notNull(),
    compiledPrompt: text("compiled_prompt"),
    firstMessage: text("first_message"),
    baseLayerVersion: text("base_layer_version"),
    notes: text("notes"),
    review: jsonb("review").$type<unknown[]>().notNull().default([]),
    error: text("error"),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    publishedBy: uuid("published_by").references(() => users.id, { onDelete: "set null" }),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("agent_versions_agent_version_key").on(t.agentId, t.version),
    uniqueIndex("agent_versions_one_draft_key")
      .on(t.agentId)
      .where(sql`${t.status} = 'draft'`),
    index("agent_versions_hotel_idx").on(t.hotelId, t.createdAt),
  ],
);

// ---------------------------------------------------------------------------
// Contactos (CRM): una ficha por huésped, identificada por su teléfono
// ---------------------------------------------------------------------------

export const contacts = pgTable(
  "contacts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    hotelId: uuid("hotel_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** Teléfono en formato internacional (+5491122334455), como se muestra. */
    phone: text("phone"),
    /**
     * Clave para unir canales: el mismo número llega distinto por teléfono y por WhatsApp
     * (en Argentina WhatsApp agrega un 9 después del 54). Ver `phoneKey()` en core.
     */
    phoneKey: text("phone_key"),
    name: text("name"),
    email: text("email"),
    notes: text("notes"),
    /** Qué busca el huésped según su última consulta (lo anota el agente de WhatsApp). */
    interest: text("interest"),
    interestAt: timestamp("interest_at", { withTimezone: true }),
    stage: leadStage("stage").notNull().default("new"),
    stageChangedAt: timestamp("stage_changed_at", { withTimezone: true }),
    tags: text("tags").array().notNull().default(sql`'{}'::text[]`),
    assignedTo: uuid("assigned_to").references(() => users.id, { onDelete: "set null" }),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("contacts_hotel_phone_key").on(t.hotelId, t.phoneKey),
    index("contacts_hotel_last_seen_idx").on(t.hotelId, t.lastSeenAt.desc()),
    index("contacts_hotel_stage_idx").on(t.hotelId, t.stage),
    index("contacts_tags_idx").using("gin", t.tags),
  ],
);

// ---------------------------------------------------------------------------
// WhatsApp: número del hotel, conversaciones y mensajes
// ---------------------------------------------------------------------------

/** El número de WhatsApp del hotel conectado por Embedded Signup (uno por hotel). */
export const whatsappAccounts = pgTable(
  "whatsapp_accounts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    hotelId: uuid("hotel_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    wabaId: text("waba_id").notNull(),
    phoneNumberId: text("phone_number_id").notNull(),
    displayPhone: text("display_phone").notNull(),
    verifiedName: text("verified_name"),
    /** Sigue usando la app WhatsApp Business en el celular a la vez (coexistencia). */
    coexistence: boolean("coexistence").notNull().default(true),
    /** Token del negocio del hotel, cifrado con AUTH_SECRET. */
    accessTokenEnc: text("access_token_enc").notNull(),
    status: waAccountStatus("status").notNull().default("connected"),
    lastError: text("last_error"),
    connectedBy: uuid("connected_by").references(() => users.id, { onDelete: "set null" }),
    connectedAt: timestamp("connected_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("whatsapp_accounts_hotel_key").on(t.hotelId), uniqueIndex("whatsapp_accounts_phone_key").on(t.phoneNumberId)],
);

/** Una conversación por huésped y canal. `mode` dice si contesta el agente o una persona. */
export const conversations = pgTable(
  "conversations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    hotelId: uuid("hotel_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    contactId: uuid("contact_id")
      .notNull()
      .references(() => contacts.id, { onDelete: "cascade" }),
    channel: text("channel").notNull().default("whatsapp"),
    status: conversationStatus("status").notNull().default("open"),
    mode: conversationMode("mode").notNull().default("bot"),
    /** Mientras sea futuro, el agente no contesta (alguien del hotel tomó el chat). */
    botPausedUntil: timestamp("bot_paused_until", { withTimezone: true }),
    assignedTo: uuid("assigned_to").references(() => users.id, { onDelete: "set null" }),
    lastMessageAt: timestamp("last_message_at", { withTimezone: true }).notNull().defaultNow(),
    /** Último mensaje del huésped: abre la ventana de 24 h en la que se puede escribir texto libre. */
    lastInboundAt: timestamp("last_inbound_at", { withTimezone: true }),
    lastPreview: text("last_preview"),
    unread: integer("unread").notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("conversations_contact_channel_key").on(t.hotelId, t.contactId, t.channel),
    index("conversations_hotel_last_idx").on(t.hotelId, t.lastMessageAt.desc()),
  ],
);

export type MessageMedia = { id?: string; mimeType?: string; caption?: string; filename?: string; latitude?: number; longitude?: number };

export const messages = pgTable(
  "messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    hotelId: uuid("hotel_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    direction: messageDirection("direction").notNull(),
    author: messageAuthor("author").notNull(),
    authorUserId: uuid("author_user_id").references(() => users.id, { onDelete: "set null" }),
    /** Id de Meta (wamid...). Único: los webhooks repetidos no duplican mensajes. */
    externalId: text("external_id"),
    type: text("type").notNull().default("text"),
    text: text("text"),
    media: jsonb("media").$type<MessageMedia>(),
    status: messageStatus("status").notNull(),
    error: text("error"),
    sentAt: timestamp("sent_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("messages_external_key").on(t.externalId),
    index("messages_conversation_idx").on(t.conversationId, t.sentAt),
    index("messages_text_search_idx").using("gin", sql`to_tsvector('simple', coalesce(${t.text}, ''))`),
  ],
);

// ---------------------------------------------------------------------------
// Llamadas
// ---------------------------------------------------------------------------

export const calls = pgTable(
  "calls",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    hotelId: uuid("hotel_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: "set null" }),
    contactId: uuid("contact_id").references(() => contacts.id, { onDelete: "set null" }),
    conversationId: text("conversation_id").notNull(),
    status: callStatus("status").notNull().default("completed"),
    callerNumber: text("caller_number"),
    direction: text("direction").notNull().default("inbound"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    durationSecs: integer("duration_secs").notNull().default(0),
    language: text("language"),
    reason: callReason("reason").notNull().default("other"),
    outcome: callOutcome("outcome").notNull().default("resolved"),
    summary: text("summary"),
    handedOff: boolean("handed_off").notNull().default(false),
    afterHours: boolean("after_hours").notNull().default(false),
    isTest: boolean("is_test").notNull().default(false),
    audioKey: text("audio_key"),
    costUsd: numeric("cost_usd", { precision: 10, scale: 4 }),
    analysis: jsonb("analysis").$type<Record<string, unknown>>(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("calls_conversation_key").on(t.conversationId),
    index("calls_hotel_started_idx").on(t.hotelId, t.startedAt.desc()),
    index("calls_contact_idx").on(t.contactId),
  ],
);

export const callMessages = pgTable(
  "call_messages",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    callId: uuid("call_id")
      .notNull()
      .references(() => calls.id, { onDelete: "cascade" }),
    hotelId: uuid("hotel_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    role: text("role").notNull(),
    text: text("text").notNull(),
    timeSecs: integer("time_secs"),
    toolName: text("tool_name"),
  },
  (t) => [
    uniqueIndex("call_messages_call_seq_key").on(t.callId, t.seq),
    index("call_messages_text_search_idx").using("gin", sql`to_tsvector('simple', ${t.text})`),
  ],
);

// ---------------------------------------------------------------------------
// Pendientes de recepción
// ---------------------------------------------------------------------------

export const handoffs = pgTable(
  "handoffs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    hotelId: uuid("hotel_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    callId: uuid("call_id").references(() => calls.id, { onDelete: "set null" }),
    contactId: uuid("contact_id").references(() => contacts.id, { onDelete: "set null" }),
    conversationId: text("conversation_id"),
    guestName: text("guest_name"),
    guestPhone: text("guest_phone"),
    reason: text("reason").notNull(),
    summary: text("summary"),
    urgency: handoffUrgency("urgency").notNull().default("normal"),
    status: handoffStatus("status").notNull().default("new"),
    assignedTo: uuid("assigned_to").references(() => users.id, { onDelete: "set null" }),
    resolvedBy: uuid("resolved_by").references(() => users.id, { onDelete: "set null" }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    notifiedAt: timestamp("notified_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("handoffs_hotel_status_idx").on(t.hotelId, t.status, t.createdAt.desc()),
    index("handoffs_conversation_idx").on(t.conversationId),
    index("handoffs_contact_idx").on(t.contactId),
  ],
);

export const handoffComments = pgTable(
  "handoff_comments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    handoffId: uuid("handoff_id")
      .notNull()
      .references(() => handoffs.id, { onDelete: "cascade" }),
    hotelId: uuid("hotel_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    body: text("body").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("handoff_comments_handoff_idx").on(t.handoffId, t.createdAt)],
);

// ---------------------------------------------------------------------------
// Reservas y cotizaciones
// ---------------------------------------------------------------------------

export const bookings = pgTable(
  "bookings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    hotelId: uuid("hotel_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    callId: uuid("call_id").references(() => calls.id, { onDelete: "set null" }),
    contactId: uuid("contact_id").references(() => contacts.id, { onDelete: "set null" }),
    conversationId: text("conversation_id"),
    kind: bookingKind("kind").notNull(),
    status: bookingStatus("status").notNull(),
    guestName: text("guest_name"),
    guestPhone: text("guest_phone"),
    guestEmail: text("guest_email"),
    checkIn: date("check_in").notNull(),
    checkOut: date("check_out").notNull(),
    nights: integer("nights").notNull(),
    adults: integer("adults").notNull().default(1),
    children: integer("children").notNull().default(0),
    roomType: text("room_type"),
    totalUsd: numeric("total_usd", { precision: 12, scale: 2 }),
    pmsId: text("pms_id"),
    notes: text("notes"),
    notifiedAt: timestamp("notified_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("bookings_hotel_created_idx").on(t.hotelId, t.createdAt.desc()),
    index("bookings_conversation_idx").on(t.conversationId),
    index("bookings_contact_idx").on(t.contactId),
  ],
);

// ---------------------------------------------------------------------------
// Métricas precalculadas
// ---------------------------------------------------------------------------

export type CountMap = Record<string, number>;

export const dailyStats = pgTable(
  "daily_stats",
  {
    hotelId: uuid("hotel_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    day: date("day").notNull(),
    calls: integer("calls").notNull().default(0),
    resolved: integer("resolved").notNull().default(0),
    handedOff: integer("handed_off").notNull().default(0),
    afterHours: integer("after_hours").notNull().default(0),
    quotes: integer("quotes").notNull().default(0),
    bookings: integer("bookings").notNull().default(0),
    revenueUsd: numeric("revenue_usd", { precision: 14, scale: 2 }).notNull().default("0"),
    durationSecs: integer("duration_secs").notNull().default(0),
    resolvedDurationSecs: integer("resolved_duration_secs").notNull().default(0),
    byReason: jsonb("by_reason").$type<CountMap>().notNull().default({}),
    byLanguage: jsonb("by_language").$type<CountMap>().notNull().default({}),
    byHour: jsonb("by_hour").$type<number[]>().notNull().default([]),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ columns: [t.hotelId, t.day] })],
);

// ---------------------------------------------------------------------------
// Auditoría, webhooks y cola
// ---------------------------------------------------------------------------

export const auditLog = pgTable(
  "audit_log",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    organizationId: uuid("organization_id").references(() => organizations.id, {
      onDelete: "cascade",
    }),
    actorUserId: uuid("actor_user_id").references(() => users.id, { onDelete: "set null" }),
    action: text("action").notNull(),
    targetType: text("target_type"),
    targetId: text("target_id"),
    before: jsonb("before"),
    after: jsonb("after"),
    ip: text("ip"),
    viaStaff: boolean("via_staff").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [index("audit_log_org_created_idx").on(t.organizationId, t.createdAt.desc())],
);

/** Bandeja de entrada de webhooks: se guarda crudo y se procesa en el worker (idempotente). */
export const webhookEvents = pgTable(
  "webhook_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    source: text("source").notNull(),
    externalId: text("external_id").notNull(),
    eventType: text("event_type").notNull(),
    payload: jsonb("payload").notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    processedAt: timestamp("processed_at", { withTimezone: true }),
    error: text("error"),
  },
  (t) => [uniqueIndex("webhook_events_source_external_key").on(t.source, t.externalId)],
);

/** Cola de trabajos sobre PostgreSQL. También es el "outbox" de avisos. */
export const jobs = pgTable(
  "jobs",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    queue: text("queue").notNull(),
    hotelId: uuid("hotel_id"),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
    status: jobStatus("status").notNull().default("queued"),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(8),
    runAt: timestamp("run_at", { withTimezone: true }).notNull().defaultNow(),
    lockedAt: timestamp("locked_at", { withTimezone: true }),
    lockedBy: text("locked_by"),
    lastError: text("last_error"),
    dedupeKey: text("dedupe_key"),
    createdAt: createdAt(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    index("jobs_queued_idx")
      .on(t.runAt)
      .where(sql`${t.status} = 'queued'`),
    index("jobs_running_idx")
      .on(t.lockedAt)
      .where(sql`${t.status} = 'running'`),
    uniqueIndex("jobs_dedupe_key")
      .on(t.dedupeKey)
      .where(sql`${t.dedupeKey} is not null`),
  ],
);
