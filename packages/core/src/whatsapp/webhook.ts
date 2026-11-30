import { z } from "zod";

/**
 * Formato (tolerante) de los webhooks de la WhatsApp Cloud API. Solo validamos lo que usamos;
 * Meta agrega campos seguido y no queremos rechazar eventos por eso.
 */
const media = z.object({ id: z.string().optional(), mime_type: z.string().optional(), caption: z.string().optional(), filename: z.string().optional() }).passthrough();

export const waMessageSchema = z
  .object({
    from: z.string(),
    to: z.string().optional(),
    id: z.string(),
    timestamp: z.string(),
    type: z.string(),
    text: z.object({ body: z.string() }).optional(),
    image: media.optional(),
    audio: media.optional(),
    video: media.optional(),
    document: media.optional(),
    sticker: media.optional(),
    location: z.object({ latitude: z.number(), longitude: z.number(), name: z.string().optional(), address: z.string().optional() }).optional(),
    button: z.object({ text: z.string() }).optional(),
    interactive: z
      .object({
        button_reply: z.object({ title: z.string() }).optional(),
        list_reply: z.object({ title: z.string() }).optional(),
      })
      .passthrough()
      .optional(),
    reaction: z.object({ emoji: z.string().optional(), message_id: z.string().optional() }).optional(),
  })
  .passthrough();
export type WaMessage = z.infer<typeof waMessageSchema>;

const statusSchema = z
  .object({
    id: z.string(),
    status: z.string(),
    timestamp: z.string(),
    recipient_id: z.string().optional(),
    errors: z.array(z.object({ code: z.number().optional(), title: z.string().optional(), message: z.string().optional() }).passthrough()).optional(),
  })
  .passthrough();

const valueSchema = z
  .object({
    metadata: z.object({ phone_number_id: z.string(), display_phone_number: z.string().optional() }).passthrough().optional(),
    contacts: z.array(z.object({ wa_id: z.string(), profile: z.object({ name: z.string().optional() }).optional() }).passthrough()).optional(),
    messages: z.array(z.unknown()).optional(),
    message_echoes: z.array(z.unknown()).optional(),
    statuses: z.array(z.unknown()).optional(),
  })
  .passthrough();

export const waWebhookSchema = z.object({
  object: z.literal("whatsapp_business_account"),
  entry: z.array(
    z.object({
      id: z.string(),
      changes: z.array(z.object({ field: z.string(), value: valueSchema })),
    }),
  ),
});
export type WaWebhook = z.infer<typeof waWebhookSchema>;
export type WaChangeValue = z.infer<typeof valueSchema>;

export const parseWaMessage = (raw: unknown) => {
  const r = waMessageSchema.safeParse(raw);
  return r.success ? r.data : null;
};
export const parseWaStatus = (raw: unknown) => {
  const r = statusSchema.safeParse(raw);
  return r.success ? r.data : null;
};

/** Texto que mostramos en el panel (y que lee el agente) para cualquier tipo de mensaje. */
export function messageText(m: WaMessage): string | null {
  switch (m.type) {
    case "text":
      return m.text?.body ?? null;
    case "button":
      return m.button?.text ?? null;
    case "interactive":
      return m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title ?? null;
    case "location": {
      const l = m.location;
      return l ? [l.name, l.address].filter(Boolean).join(", ") || `Ubicación ${l.latitude}, ${l.longitude}` : null;
    }
    case "reaction":
      return m.reaction?.emoji ? `Reaccionó ${m.reaction.emoji}` : null;
    default: {
      const md = (m as Record<string, unknown>)[m.type] as { caption?: string } | undefined;
      return md?.caption ?? null;
    }
  }
}

export function messageMedia(m: WaMessage) {
  if (m.type === "location" && m.location) return { latitude: m.location.latitude, longitude: m.location.longitude };
  const md = (m as Record<string, unknown>)[m.type] as { id?: string; mime_type?: string; caption?: string; filename?: string } | undefined;
  if (!md || typeof md !== "object" || !("id" in md)) return null;
  return { id: md.id, mimeType: md.mime_type, caption: md.caption, filename: md.filename };
}

/** Lo que se ve en la lista de chats cuando el mensaje no es texto. */
export const typeLabels: Record<string, string> = {
  image: "📷 Foto",
  audio: "🎤 Audio",
  video: "🎬 Video",
  document: "📄 Documento",
  sticker: "Sticker",
  location: "📍 Ubicación",
  contacts: "Contacto compartido",
};
