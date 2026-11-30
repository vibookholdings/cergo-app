import type { Db } from "@cergo/db";
import type {
  ChatAgentLlm,
  Mailer,
  ObjectStorage,
  PmsAdapter,
  VoiceAgentProvider,
  WhatsappCloudApi,
  WhatsappSender,
} from "@cergo/integrations";
import type { AiReviewer } from "./agent/review";
import type { Logger } from "./logger";

export type AppConfig = {
  env: "development" | "test" | "production";
  /** URL pública del panel, para los links de los mails. */
  appUrl: string;
  /** Secreto para cifrar semillas de 2FA. */
  authSecret: string;
  /** Exigir 2FA al equipo CERGO para entrar al panel interno. */
  requireStaffMfa: boolean;
  /** Costo estimado por minuto de llamada (USD), para el panel interno. */
  costPerMinuteUsd: number;
  /**
   * App de Meta de CERGO para la WhatsApp Cloud API (Tech Provider). null = WhatsApp sin
   * configurar: el panel no ofrece conectar el número y el webhook responde 503.
   */
  whatsapp: {
    appId: string;
    appSecret: string;
    /** Token que Meta manda al verificar el webhook (lo elegimos nosotros). */
    verifyToken: string;
    /** Configuración de Embedded Signup creada en el panel de Meta (con coexistencia). */
    configId: string;
    graphVersion: string;
  } | null;
};

/** Todo lo que la lógica de negocio necesita del mundo exterior. Se arma una vez por proceso. */
export type Deps = {
  db: Db;
  log: Logger;
  config: AppConfig;
  mailer: Mailer;
  /** Avisos internos por WhatsApp (Twilio). */
  whatsapp: WhatsappSender;
  /** WhatsApp Cloud API de Meta: el número de cada hotel. */
  whatsappCloud: WhatsappCloudApi;
  /** Modelo que contesta el WhatsApp de los hoteles (Claude). Sin configurar, el agente no responde. */
  chatAgent: ChatAgentLlm;
  voice: VoiceAgentProvider;
  storage: ObjectStorage;
  pms: PmsAdapter;
  aiReviewer: AiReviewer | null;
};
