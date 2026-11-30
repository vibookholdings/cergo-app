import {
  agentConfigSchema,
  availabilityToolInput,
  bookingToolInput,
  handoffToolInput,
  quoteToolInput,
  type AgentConfig,
} from "@cergo/contracts";
import { agentConfigVersions, agents, and, contacts, conversations, desc, eq, gt, messages, sql, organizations, whatsappAccounts, withTenant } from "@cergo/db";
import { normalizeHistory, type ChatTool, type ChatTurn } from "@cergo/integrations";
import { z } from "zod";
import { compileWhatsappAgent, formatMonthDay } from "../agent/compose";
import { recordContactInterest } from "../contacts/service";
import type { Deps } from "../deps";
import { createHandoffFromAgent } from "../handoffs/service";
import { localParts } from "../hours";
import { enqueue } from "../queue/queue";
import { availabilityTool, bookingTool, handoffTool, quoteTool, type ToolContext, type ToolResponse } from "../tools/service";
import { isBotActive } from "./service";
import { typeLabels } from "./webhook";

/**
 * Agente de WhatsApp: contesta solo los chats en modo agente, con el mismo conocimiento y las
 * mismas herramientas que el agente de voz del hotel. Corre en el worker (trabajo
 * `whatsapp.agent_reply`), unos segundos después de cada mensaje del huésped, para responder
 * de una vez cuando alguien escribe en varios mensajes seguidos.
 */

const HISTORY_LIMIT = 30;

/** En SQL y no con el Date de JS: Postgres guarda microsegundos y JS solo milisegundos. */
const createdAtOf = (id: string) => sql`(select m.created_at from messages m where m.id = ${id})`;

// ---------------------------------------------------------------------------
// Herramientas (mismas que el agente de voz, más la ficha del huésped)
// ---------------------------------------------------------------------------

const isoDate = { type: "string", description: "Fecha en formato AAAA-MM-DD" } as const;
const people = {
  adults: { type: "integer", minimum: 1, description: "Cantidad de adultos" },
  children: { type: "integer", minimum: 0, description: "Cantidad de menores" },
} as const;

export const whatsappTools: ChatTool[] = [
  {
    name: "cotizar",
    description:
      "Calcula las tarifas de una estadía con la información del hotel. Usala apenas tengas fechas de entrada y salida y la cantidad de personas. Devuelve las opciones de habitación con precio por noche y total, en dólares.",
    inputSchema: {
      type: "object",
      properties: {
        check_in: isoDate,
        check_out: isoDate,
        ...people,
        room_type: { type: "string", description: "Tipo de habitación, si el huésped tiene preferencia" },
      },
      required: ["check_in", "check_out", "adults"],
    },
  },
  {
    name: "consultar_disponibilidad",
    description:
      "Consulta la disponibilidad en el sistema del hotel para esas fechas. Si el hotel no tiene el sistema conectado, lo dice: en ese caso cotizá y dejá la reserva cargada para que recepción la confirme.",
    inputSchema: { type: "object", properties: { check_in: isoDate, check_out: isoDate, ...people }, required: ["check_in", "check_out", "adults"] },
  },
  {
    name: "reservar",
    description:
      "Deja cargada una reserva pendiente para que recepción la confirme y le mande el link de pago al huésped. Usala solo después de mandar el resumen y que el huésped confirme de forma explícita.",
    inputSchema: {
      type: "object",
      properties: {
        guest_name: { type: "string", description: "Nombre y apellido" },
        guest_email: { type: "string", description: "Mail del huésped" },
        guest_phone: { type: "string", description: "Solo si el huésped da un teléfono distinto al de este chat" },
        check_in: isoDate,
        check_out: isoDate,
        ...people,
        room_type: { type: "string", description: "Habitación elegida, tal como figura en la información del hotel" },
        notes: { type: "string", description: "Pedidos especiales" },
      },
      required: ["guest_name", "check_in", "check_out", "adults", "room_type"],
    },
  },
  {
    name: "derivar_a_recepcion",
    description:
      "Le pasa el chat a una persona de recepción y le avisa. Usala en los casos de derivación. El resumen tiene que permitir que recepción retome sin volver a preguntar.",
    inputSchema: {
      type: "object",
      properties: {
        reason: { type: "string", description: "Motivo en pocas palabras" },
        summary: { type: "string", description: "Resumen de lo que pidió el huésped y lo que ya le dijiste" },
        urgency: { type: "string", enum: ["normal", "high", "emergency"] },
        guest_name: { type: "string", description: "Nombre del huésped, si lo sabés" },
      },
      required: ["reason", "summary"],
    },
  },
  {
    name: "registrar_interes",
    description:
      "Anota en la ficha del huésped su nombre, su mail y qué está buscando, para que el hotel pueda hacerle seguimiento. Usala cuando aparezca alguno de esos datos o cambie lo que busca. No hace falta avisarle al huésped.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Nombre y apellido" },
        email: { type: "string" },
        interest: {
          type: "string",
          description: "Qué busca, en una línea: fechas, personas, habitación, motivo del viaje o pedido. Ej: '2 adultos del 14 al 17/12, doble con vista al mar, luna de miel'",
        },
      },
    },
  },
];

const interestInput = z.object({
  name: z.string().trim().max(160).optional(),
  email: z.string().trim().email().max(160).optional().or(z.literal("").transform(() => undefined)),
  interest: z.string().trim().max(1000).optional(),
});

const asText = (r: ToolResponse) => JSON.stringify(r);
const invalid = (err: z.ZodError) => ({
  result: `Datos inválidos: ${err.issues.map((i) => `${i.path.join(".") || "entrada"}: ${i.message}`).join("; ")}. Corregí y volvé a intentar.`,
  isError: true,
});

/** Corre una herramienta del agente con los datos de este chat. Exportada para tests. */
export async function executeWhatsappTool(
  deps: Deps,
  ctx: ToolContext & { contactId: string; contactPhone: string | null; conversationRef: string },
  name: string,
  raw: unknown,
): Promise<{ result: string; isError?: boolean }> {
  const base = { ...(typeof raw === "object" && raw ? raw : {}), conversation_id: ctx.conversationRef };
  switch (name) {
    case "cotizar": {
      const p = quoteToolInput.safeParse(base);
      return p.success ? { result: asText(await quoteTool(deps, ctx, p.data)) } : invalid(p.error);
    }
    case "consultar_disponibilidad": {
      const p = availabilityToolInput.safeParse(base);
      return p.success ? { result: asText(await availabilityTool(deps, ctx, p.data)) } : invalid(p.error);
    }
    case "reservar": {
      const withPhone = { ...base, guest_phone: (base as { guest_phone?: string }).guest_phone || ctx.contactPhone || "" };
      const p = bookingToolInput.safeParse(withPhone);
      return p.success ? { result: asText(await bookingTool(deps, ctx, p.data)) } : invalid(p.error);
    }
    case "derivar_a_recepcion": {
      const p = handoffToolInput.safeParse({ ...base, guest_phone: ctx.contactPhone ?? undefined });
      return p.success ? { result: asText(await handoffTool(deps, ctx, p.data)) } : invalid(p.error);
    }
    case "registrar_interes": {
      const p = interestInput.safeParse(raw ?? {});
      if (!p.success) return invalid(p.error);
      await withTenant(deps.db, ctx.hotelId, (tx) => recordContactInterest(tx, ctx.contactId, p.data));
      return { result: JSON.stringify({ ok: true, message: "Anotado en la ficha." }) };
    }
    default:
      return { result: `No existe la herramienta ${name}.`, isError: true };
  }
}

// ---------------------------------------------------------------------------
// Trabajo whatsapp.agent_reply
// ---------------------------------------------------------------------------

export type AgentReplyOutcome =
  | "replied"
  | "no_reply"
  | "superseded"
  | "already_answered"
  | "bot_paused"
  | "not_connected"
  | "no_config"
  | "llm_disabled"
  | "not_found";

const WEEKDAY_NAMES = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];

function contextBlock(now: Date, tz: string, contact: { name: string | null; phone: string | null; interest: string | null }): string {
  const p = localParts(now, tz);
  return [
    "# Contexto de este chat",
    `- Hoy es ${WEEKDAY_NAMES[Number(p.weekday)]} ${formatMonthDay(p.day.slice(5))} de ${p.day.slice(0, 4)} (${p.day}), son las ${p.time} en el hotel. Usá esta fecha para interpretar "este fin de semana", "el mes que viene", etc.`,
    `- Huésped: ${contact.name ?? "todavía no dijo su nombre"}. Teléfono de este chat: ${contact.phone ?? "desconocido"}.`,
    contact.interest ? `- Lo que anotamos antes que busca: ${contact.interest}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/** Arma la conversación para el modelo: el huésped es "user"; el agente y el hotel, "assistant". */
export function toChatHistory(rows: { direction: "in" | "out"; type: string; text: string | null; status: string }[]): ChatTurn[] {
  return rows
    .filter((r) => !(r.direction === "out" && r.status === "failed"))
    .map((r) => {
      const label = typeLabels[r.type];
      const text = r.text ?? "";
      const body = r.type === "text" ? text : `[${label ?? r.type}${text ? `: ${text}` : ""}]`;
      return { role: r.direction === "in" ? ("user" as const) : ("assistant" as const), text: body };
    });
}

export async function runWhatsappAgentReply(deps: Deps, messageId: string): Promise<AgentReplyOutcome> {
  const [row] = await deps.db
    .select({ msg: messages, conv: conversations, contact: contacts, tz: organizations.timezone, hotelName: organizations.name })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .innerJoin(contacts, eq(contacts.id, conversations.contactId))
    .innerJoin(organizations, eq(organizations.id, messages.hotelId))
    .where(eq(messages.id, messageId))
    .limit(1);
  if (!row || row.msg.direction !== "in") return "not_found";
  const { msg, conv, contact } = row;
  const hotelId = msg.hotelId;

  // Si el huésped siguió escribiendo, contesta el trabajo del último mensaje (que ve todo).
  const [newer] = await deps.db
    .select({ id: messages.id, direction: messages.direction })
    .from(messages)
    .where(and(eq(messages.conversationId, conv.id), gt(messages.createdAt, createdAtOf(msg.id))))
    .orderBy(desc(messages.createdAt))
    .limit(1);
  if (newer?.direction === "in") return "superseded";
  if (newer) return "already_answered"; // ya le contestó alguien (recepción o el agente)

  if (!isBotActive(conv)) return "bot_paused";
  if (conv.mode === "human") {
    // La pausa por haber escrito alguien del hotel venció: vuelve el agente.
    await withTenant(deps.db, hotelId, (tx) =>
      tx.update(conversations).set({ mode: "bot", botPausedUntil: null }).where(eq(conversations.id, conv.id)),
    );
  }

  const [account] = await deps.db
    .select({ status: whatsappAccounts.status })
    .from(whatsappAccounts)
    .where(eq(whatsappAccounts.hotelId, hotelId))
    .limit(1);
  if (account?.status !== "connected") return "not_connected";

  const [agent] = await deps.db
    .select({ id: agents.id, config: agentConfigVersions.config })
    .from(agents)
    .innerJoin(agentConfigVersions, eq(agentConfigVersions.id, agents.publishedVersionId))
    .where(eq(agents.hotelId, hotelId))
    .limit(1);
  const parsed = agentConfigSchema.safeParse(agent?.config);
  if (!agent || !parsed.success) return "no_config";
  const config: AgentConfig = parsed.data;

  if (!deps.chatAgent.configured) return "llm_disabled";

  const recent = await deps.db
    .select({ direction: messages.direction, type: messages.type, text: messages.text, status: messages.status })
    .from(messages)
    .where(eq(messages.conversationId, conv.id))
    // Por orden de llegada: el horario de WhatsApp viene en segundos y desordena los mensajes seguidos.
    .orderBy(desc(messages.createdAt))
    .limit(HISTORY_LIMIT);
  recent.reverse();

  const ctx = {
    hotelId,
    hotelName: row.hotelName,
    timezone: row.tz,
    agentId: agent.id,
    config,
    contactId: contact.id,
    contactPhone: contact.phone,
    conversationRef: `wa:${conv.id}`,
  };
  const result = await deps.chatAgent.run({
    system: compileWhatsappAgent(config).prompt,
    context: contextBlock(new Date(), row.tz, contact),
    history: normalizeHistory(toChatHistory(recent)),
    tools: whatsappTools,
    execute: (name, input) => executeWhatsappTool(deps, ctx, name, input),
  });
  deps.log.info(
    { hotelId, conversationId: conv.id, stopReason: result.stopReason, tools: result.toolCalls.map((t) => t.name), usage: result.usage },
    "Agente de WhatsApp",
  );

  const text = result.text.trim().slice(0, 4000);
  if (!text) {
    if (result.stopReason !== "end_turn") await reportStuck(deps, hotelId, conv.id, contact, `El agente no pudo responder (${result.stopReason})`);
    return "no_reply";
  }

  return withTenant(deps.db, hotelId, async (tx) => {
    // Mientras pensaba, alguien del hotel pudo tomar el chat o el huésped pudo escribir de nuevo.
    const [now] = await tx.select().from(conversations).where(eq(conversations.id, conv.id)).limit(1);
    if (!now || !isBotActive(now)) return "bot_paused" as const;
    const [later] = await tx
      .select({ id: messages.id })
      .from(messages)
      .where(and(eq(messages.conversationId, conv.id), gt(messages.createdAt, createdAtOf(msg.id))))
      .limit(1);
    if (later) return "superseded" as const;
    const sentAt = new Date();
    const [out] = await tx
      .insert(messages)
      .values({ conversationId: conv.id, hotelId, direction: "out", author: "agent", type: "text", text, status: "queued", sentAt })
      .returning({ id: messages.id });
    await tx
      .update(conversations)
      .set({ lastMessageAt: sentAt, lastPreview: text.slice(0, 140) })
      .where(eq(conversations.id, conv.id));
    await enqueue(tx, { queue: "whatsapp.send", hotelId, payload: { messageId: out!.id }, dedupeKey: `whatsapp.send:${out!.id}`, maxAttempts: 5 });
    return "replied" as const;
  });
}

/** El agente se trabó: queda un pendiente para recepción (que además les llega como aviso). */
async function reportStuck(
  deps: Deps,
  hotelId: string,
  conversationId: string,
  contact: { id: string; name: string | null; phone: string | null },
  reason: string,
): Promise<void> {
  await withTenant(deps.db, hotelId, (tx) =>
    createHandoffFromAgent(tx, hotelId, {
      conversationId: `wa:${conversationId}`,
      contactId: contact.id,
      guestName: contact.name ?? undefined,
      guestPhone: contact.phone ?? undefined,
      reason: "El agente de WhatsApp no pudo contestar",
      summary: `${reason}. Revisá el chat en el panel y respondé desde ahí.`,
      urgency: "high",
    }),
  );
}

/** Cuando `whatsapp.agent_reply` agota los reintentos (por ejemplo, la API de Claude caída). */
export async function markAgentReplyFailed(deps: Deps, messageId: string, error: string): Promise<void> {
  const [row] = await deps.db
    .select({ hotelId: messages.hotelId, conversationId: messages.conversationId, contactId: contacts.id, name: contacts.name, phone: contacts.phone })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .innerJoin(contacts, eq(contacts.id, conversations.contactId))
    .where(eq(messages.id, messageId))
    .limit(1);
  if (!row) return;
  await reportStuck(deps, row.hotelId, row.conversationId, { id: row.contactId, name: row.name, phone: row.phone }, `Error: ${error.slice(0, 200)}`);
}
