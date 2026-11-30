import { createHmac, timingSafeEqual } from "node:crypto";
import { ensureOk, fetchWithTimeout, IntegrationError } from "./http";

/**
 * WhatsApp Cloud API oficial de Meta. CERGO es "Tech Provider": cada hotel conecta su propio
 * número desde el panel (Embedded Signup) y puede seguir usando la app WhatsApp Business en el
 * celular a la vez (coexistencia). Los mensajes que el hotel manda desde la app llegan como
 * `smb_message_echoes`, así el panel ve la conversación completa.
 */

export type OutgoingWhatsapp =
  | { type: "text"; body: string }
  | { type: "template"; name: string; language: string; bodyParams?: string[] };

export type PhoneNumberInfo = { displayPhone: string; verifiedName: string | null; platformType: string | null };

export interface WhatsappCloudApi {
  readonly configured: boolean;
  /** Canjea el código del Embedded Signup por el token del negocio del hotel. */
  exchangeCode(code: string): Promise<string>;
  /** Suscribe la app de CERGO a los webhooks de la cuenta de WhatsApp Business del hotel. */
  subscribeApp(wabaId: string, token: string): Promise<void>;
  getPhoneNumber(phoneNumberId: string, token: string): Promise<PhoneNumberInfo>;
  /** Coexistencia: pide a Meta que sincronice contactos e historial de la app del celular. */
  requestAppSync(phoneNumberId: string, token: string): Promise<void>;
  send(phoneNumberId: string, token: string, to: string, msg: OutgoingWhatsapp): Promise<{ id: string }>;
  markRead(phoneNumberId: string, token: string, messageId: string): Promise<void>;
}

export class MetaWhatsappCloud implements WhatsappCloudApi {
  readonly configured = true;
  private readonly base: string;

  constructor(
    private readonly appId: string,
    private readonly appSecret: string,
    graphVersion = "v23.0",
  ) {
    this.base = `https://graph.facebook.com/${graphVersion}`;
  }

  private async call<T>(path: string, token: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    const res = await fetchWithTimeout(`${this.base}/${path}`, {
      method: init.method ?? "GET",
      headers: { authorization: `Bearer ${token}`, ...(init.body ? { "content-type": "application/json" } : {}) },
      body: init.body ? JSON.stringify(init.body) : undefined,
      timeoutMs: 15_000,
    });
    await ensureOk("whatsapp", res);
    return (await res.json()) as T;
  }

  async exchangeCode(code: string): Promise<string> {
    const url = new URL(`${this.base}/oauth/access_token`);
    url.searchParams.set("client_id", this.appId);
    url.searchParams.set("client_secret", this.appSecret);
    url.searchParams.set("code", code);
    const res = await fetchWithTimeout(url.toString(), { timeoutMs: 15_000 });
    await ensureOk("whatsapp", res);
    const data = (await res.json()) as { access_token?: string };
    if (!data.access_token) throw new IntegrationError("whatsapp", "Meta no devolvió el token", undefined, false);
    return data.access_token;
  }

  async subscribeApp(wabaId: string, token: string): Promise<void> {
    await this.call(`${encodeURIComponent(wabaId)}/subscribed_apps`, token, { method: "POST" });
  }

  async getPhoneNumber(phoneNumberId: string, token: string): Promise<PhoneNumberInfo> {
    const data = await this.call<{ display_phone_number?: string; verified_name?: string; platform_type?: string }>(
      `${encodeURIComponent(phoneNumberId)}?fields=display_phone_number,verified_name,platform_type`,
      token,
    );
    return { displayPhone: data.display_phone_number ?? "", verifiedName: data.verified_name ?? null, platformType: data.platform_type ?? null };
  }

  async requestAppSync(phoneNumberId: string, token: string): Promise<void> {
    for (const syncType of ["smb_app_state_sync", "history"]) {
      await this.call(`${encodeURIComponent(phoneNumberId)}/smb_app_data`, token, {
        method: "POST",
        body: { messaging_product: "whatsapp", sync_type: syncType },
      });
    }
  }

  async send(phoneNumberId: string, token: string, to: string, msg: OutgoingWhatsapp): Promise<{ id: string }> {
    const body =
      msg.type === "text"
        ? { type: "text", text: { body: msg.body, preview_url: false } }
        : {
            type: "template",
            template: {
              name: msg.name,
              language: { code: msg.language },
              ...(msg.bodyParams?.length
                ? { components: [{ type: "body", parameters: msg.bodyParams.map((text) => ({ type: "text", text })) }] }
                : {}),
            },
          };
    const data = await this.call<{ messages?: { id: string }[] }>(`${encodeURIComponent(phoneNumberId)}/messages`, token, {
      method: "POST",
      body: { messaging_product: "whatsapp", recipient_type: "individual", to: to.replace(/^\+/, ""), ...body },
    });
    const id = data.messages?.[0]?.id;
    if (!id) throw new IntegrationError("whatsapp", "Meta no devolvió el id del mensaje");
    return { id };
  }

  async markRead(phoneNumberId: string, token: string, messageId: string): Promise<void> {
    await this.call(`${encodeURIComponent(phoneNumberId)}/messages`, token, {
      method: "POST",
      body: { messaging_product: "whatsapp", status: "read", message_id: messageId },
    });
  }
}

/** Para desarrollo y tests: no habla con Meta, guarda lo que se habría enviado. */
export class MemoryWhatsappCloud implements WhatsappCloudApi {
  readonly sent: { phoneNumberId: string; to: string; msg: OutgoingWhatsapp; id: string }[] = [];
  readonly read: string[] = [];
  /** Si se setea, el próximo envío falla con este error. */
  failNext: IntegrationError | null = null;
  private n = 0;

  constructor(readonly configured = false) {}

  async exchangeCode(code: string): Promise<string> {
    return `token-de-prueba-${code}`;
  }
  async subscribeApp(): Promise<void> {}
  async getPhoneNumber(): Promise<PhoneNumberInfo> {
    return { displayPhone: "+54 9 294 400-0000", verifiedName: "Hotel de prueba", platformType: "CLOUD_API" };
  }
  async requestAppSync(): Promise<void> {}
  async send(phoneNumberId: string, _token: string, to: string, msg: OutgoingWhatsapp): Promise<{ id: string }> {
    if (this.failNext) {
      const err = this.failNext;
      this.failNext = null;
      throw err;
    }
    const id = `wamid.prueba.${++this.n}`;
    this.sent.push({ phoneNumberId, to, msg, id });
    return { id };
  }
  async markRead(_phoneNumberId: string, _token: string, messageId: string): Promise<void> {
    this.read.push(messageId);
  }
}

/** Valida la firma `X-Hub-Signature-256` de los webhooks de Meta (HMAC-SHA256 con el secreto de la app). */
export function verifyMetaSignature(rawBody: string, header: string | null | undefined, appSecret: string): boolean {
  if (!header?.startsWith("sha256=")) return false;
  const expected = createHmac("sha256", appSecret).update(rawBody).digest("hex");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(header.slice(7), "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export function signMetaPayload(rawBody: string, appSecret: string): string {
  return `sha256=${createHmac("sha256", appSecret).update(rawBody).digest("hex")}`;
}
