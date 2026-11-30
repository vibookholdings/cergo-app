"use client";

import type { WhatsappAccountInfo } from "@cergo/contracts";
import { CheckCircle2, MessageCircle } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, errorMessage } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import { useApi } from "@/lib/use-api";
import { useHotel } from "./shell";
import { Alert, Button, Card, CardHeader, Loading } from "./ui";

type FbLoginResponse = { authResponse?: { code?: string } | null; status?: string };
type FbSdk = {
  init(opts: { appId: string; autoLogAppEvents: boolean; xfbml: boolean; version: string }): void;
  login(cb: (r: FbLoginResponse) => void, opts: Record<string, unknown>): void;
};
declare global {
  interface Window {
    FB?: FbSdk;
    fbAsyncInit?: () => void;
  }
}

/** Carga el SDK de Facebook una sola vez (lo necesita el Embedded Signup de Meta). */
function loadFacebookSdk(appId: string, version: string): Promise<FbSdk> {
  if (window.FB) return Promise.resolve(window.FB);
  return new Promise((resolve, reject) => {
    window.fbAsyncInit = () => {
      window.FB!.init({ appId, autoLogAppEvents: true, xfbml: false, version });
      resolve(window.FB!);
    };
    const s = document.createElement("script");
    s.src = "https://connect.facebook.net/es_LA/sdk.js";
    s.async = true;
    s.defer = true;
    s.crossOrigin = "anonymous";
    s.onerror = () => reject(new Error("No se pudo cargar Facebook. Revisá que no lo bloquee una extensión del navegador."));
    document.body.appendChild(s);
  });
}

/**
 * Conexión del WhatsApp del hotel. Usa el Embedded Signup de Meta con coexistencia: el hotel
 * escanea un QR desde la app WhatsApp Business del celular y sigue usándola como siempre.
 */
export function WhatsappConnectCard() {
  const hotel = useHotel();
  const path = `/h/${hotel.id}/whatsapp`;
  const { data, error, mutate } = useApi<WhatsappAccountInfo>(path);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: "error" | "success" | "info"; text: string } | null>(null);
  const session = useRef<{ wabaId?: string; phoneNumberId?: string }>({});

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (!/(^|\.)facebook\.com$/.test(new URL(event.origin).hostname)) return;
      try {
        const payload = typeof event.data === "string" ? JSON.parse(event.data) : event.data;
        if (payload?.type !== "WA_EMBEDDED_SIGNUP") return;
        if (String(payload.event).startsWith("FINISH")) {
          session.current = { wabaId: payload.data?.waba_id, phoneNumberId: payload.data?.phone_number_id };
        } else if (payload.event === "CANCEL") {
          setMsg({ tone: "info", text: "Se canceló la conexión. Podés volver a intentarlo cuando quieras." });
        }
      } catch {
        // mensajes de Facebook que no son del alta
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  async function connect() {
    if (!data?.signup) return;
    setBusy(true);
    setMsg(null);
    session.current = {};
    try {
      const fb = await loadFacebookSdk(data.signup.appId, data.signup.graphVersion);
      const code = await new Promise<string | null>((resolve) =>
        fb.login((r) => resolve(r.authResponse?.code ?? null), {
          config_id: data.signup!.configId,
          response_type: "code",
          override_default_response_type: true,
          extras: { setup: {}, featureType: "whatsapp_business_app_onboarding", sessionInfoVersion: "3" },
        }),
      );
      // El mensaje con los ids llega por postMessage, a veces un poco después del código.
      for (let i = 0; i < 20 && !session.current.phoneNumberId; i++) await new Promise((r) => setTimeout(r, 150));
      const { wabaId, phoneNumberId } = session.current;
      if (!code || !wabaId || !phoneNumberId) {
        setMsg((m) => m ?? { tone: "info", text: "No se completó la conexión. Podés volver a intentarlo." });
        return;
      }
      const info = await api<WhatsappAccountInfo>(`${path}/connect`, { method: "POST", body: { code, wabaId, phoneNumberId } });
      mutate(info);
      setMsg({ tone: "success", text: "¡Listo! El WhatsApp del hotel quedó conectado. Los chats van a aparecer en Chats." });
    } catch (err) {
      setMsg({ tone: "error", text: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  }

  async function disconnect() {
    if (!window.confirm("¿Desconectar el WhatsApp del hotel de CERGO? El agente deja de contestar y el celular sigue funcionando como siempre.")) return;
    setBusy(true);
    try {
      mutate(await api<WhatsappAccountInfo>(path, { method: "DELETE" }));
      setMsg(null);
    } catch (err) {
      setMsg({ tone: "error", text: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  }

  const acc = data?.account;
  const connected = acc?.status === "connected";
  return (
    <Card>
      <CardHeader title="WhatsApp del hotel" description="El mismo número que ya usan. Siguen usando la app en el celular y el agente contesta cuando no llegan." />
      <div className="p-5 flex flex-col gap-4 text-[0.92rem]">
        {error && <Alert tone="error">{error.message}</Alert>}
        {!data && !error && <Loading />}
        {data && connected && (
          <div className="flex items-start gap-3">
            <CheckCircle2 className="size-5 text-lime-ink shrink-0 mt-0.5" aria-hidden />
            <div>
              <p className="font-semibold">{acc.verifiedName ?? "WhatsApp conectado"} · {acc.displayPhone}</p>
              <p className="text-muted">Conectado el {formatDateTime(acc.connectedAt, hotel.timezone)}.{acc.coexistence && " El celular sigue funcionando como siempre."}</p>
            </div>
          </div>
        )}
        {data && !connected && (
          <>
            <div className="flex items-start gap-3">
              <MessageCircle className="size-5 text-brand shrink-0 mt-0.5" aria-hidden />
              <ol className="list-decimal pl-4 text-muted flex flex-col gap-1">
                <li>Tocá “Conectar WhatsApp” e ingresá con el Facebook de quien administra el hotel.</li>
                <li>Elegí “Conectar la app WhatsApp Business” y escaneá el QR desde el celular del hotel.</li>
                <li>Listo: los chats aparecen en CERGO y el agente empieza a contestar.</li>
              </ol>
            </div>
            {acc?.status === "error" && acc.lastError && <Alert tone="warn">{acc.lastError}</Alert>}
            {!data.available && <Alert tone="info">Estamos terminando de habilitar WhatsApp en CERGO. Te avisamos apenas puedas conectarlo.</Alert>}
          </>
        )}
        {msg && <Alert tone={msg.tone}>{msg.text}</Alert>}
        {data && (
          <div className="flex flex-wrap gap-2">
            {!connected && (
              <Button type="button" onClick={connect} loading={busy} disabled={!data.available}>
                Conectar WhatsApp
              </Button>
            )}
            {connected && (
              <Button type="button" variant="danger" size="sm" onClick={disconnect} loading={busy}>
                Desconectar
              </Button>
            )}
          </div>
        )}
      </div>
    </Card>
  );
}
