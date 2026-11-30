"use client";

import type { ConversationDetail, ConversationListItem, MessageItem } from "@cergo/contracts";
import { ArrowLeft, Bot, BookUser, Check, CheckCheck, Clock, Hand, MessageCircle, Search, Send, Smartphone, TriangleAlert } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { LoadMore } from "@/components/list";
import { useHotel } from "@/components/shell";
import { Alert, Button, ButtonLink, Card, EmptyState, Input, Loading, PageHeader, Pill, Tabs, Textarea } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import { formatDateTime, formatRelative, formatTime } from "@/lib/format";
import { useApi } from "@/lib/use-api";
import { useDebounced } from "@/lib/use-debounced";
import { qs, usePaged } from "@/lib/use-paged";
import { usePolling } from "@/lib/use-polling";

type Filter = "all" | "unread" | "human" | "mine";

export default function ChatsPage() {
  return (
    <Suspense fallback={<Loading />}>
      <Chats />
    </Suspense>
  );
}

function Chats() {
  const hotel = useHotel();
  const router = useRouter();
  const params = useSearchParams();
  const selected = params.get("c");
  const [filter, setFilter] = useState<Filter>("all");
  const [closed, setClosed] = useState(false);
  const [search, setSearch] = useState("");
  const q = useDebounced(search.trim());
  const listPath = `/h/${hotel.id}/conversations${qs({ filter, status: closed ? "closed" : "open", q })}`;
  const paged = usePaged<ConversationListItem>(listPath);
  usePolling(paged.reload, 8000);
  const open = (id: string | null) => router.replace(`${hotel.base}/chats${id ? `?c=${id}` : ""}`, { scroll: false });

  return (
    <>
      <div className={cn(selected && "hidden lg:block")}>
        <PageHeader title="Chats" description="Las conversaciones de WhatsApp del hotel. El agente contesta solo; si alguien del equipo escribe, el agente se corre de ese chat." />
      </div>
      <div className="grid lg:grid-cols-[360px_1fr] gap-5 items-start">
        <div className={cn("flex flex-col gap-3 min-w-0", selected && "hidden lg:flex")}>
          <div className="relative">
            <Search className="size-4 text-soft absolute left-3 top-1/2 -translate-y-1/2" aria-hidden />
            <Input type="search" aria-label="Buscar chats" className="pl-9" placeholder="Nombre, teléfono o lo que dijeron" value={search} onChange={(e) => setSearch(e.target.value)} />
          </div>
          <Tabs
            value={filter}
            onChange={setFilter}
            options={[
              { value: "all", label: "Todos" },
              { value: "unread", label: "Sin leer" },
              { value: "human", label: "Con persona" },
              { value: "mine", label: "Míos" },
            ]}
          />
          {paged.error && <Alert tone="error">{paged.error.message}</Alert>}
          {!paged.ready && !paged.error && <Loading />}
          {paged.ready && (
            <Card>
              {paged.items.length === 0 ? (
                <EmptyState icon={<MessageCircle className="size-5" />} title={q || filter !== "all" ? "No hay chats con ese filtro" : "Todavía no hay chats"}>
                  {q || filter !== "all" ? "Probá con otro filtro." : hotel.can("hotel:settings") ? "Conectá el WhatsApp del hotel en Ajustes y los chats van a aparecer acá." : "Cuando un huésped escriba al WhatsApp del hotel, lo vas a ver acá."}
                </EmptyState>
              ) : (
                <ul className="divide-y divide-line">
                  {paged.items.map((c) => (
                    <li key={c.id}>
                      <button
                        type="button"
                        onClick={() => open(c.id)}
                        aria-current={c.id === selected ? "true" : undefined}
                        className={cn("w-full text-left px-4 py-3 hover:bg-brand/4 transition-colors", c.id === selected && "bg-brand/6")}
                      >
                        <div className="flex items-baseline gap-2">
                          <p className={cn("flex-1 min-w-0 truncate", c.unread > 0 ? "font-bold" : "font-semibold")}>{c.contact.name ?? c.contact.phone ?? "Sin nombre"}</p>
                          <span className="text-[0.76rem] text-soft shrink-0">{formatRelative(c.lastMessageAt)}</span>
                        </div>
                        <div className="flex items-center gap-2 mt-0.5">
                          <p className={cn("flex-1 min-w-0 truncate text-[0.88rem]", c.unread > 0 ? "text-ink" : "text-muted")}>{c.lastPreview ?? " "}</p>
                          {c.mode === "human" && <Hand className="size-3.5 text-warn-ink shrink-0" aria-label="Lo atiende una persona" />}
                          {c.unread > 0 && <span className="min-w-5 h-5 px-1.5 rounded-full bg-brand text-brand-ink text-[0.72rem] font-bold grid place-items-center tabular">{c.unread}</span>}
                        </div>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          )}
          <LoadMore {...paged} />
          <button type="button" className="text-[0.84rem] text-muted hover:text-ink self-start" onClick={() => setClosed(!closed)}>
            {closed ? "Ver chats abiertos" : "Ver chats cerrados"}
          </button>
        </div>
        <div className={cn("min-w-0", !selected && "hidden lg:block")}>
          {selected ? (
            <ConversationPane key={selected} id={selected} onBack={() => open(null)} onChange={() => void paged.reload()} />
          ) : (
            <Card className="hidden lg:block">
              <EmptyState icon={<MessageCircle className="size-5" />} title="Elegí un chat">
                Vas a ver la conversación completa: lo que escribió el huésped, lo que contestó el agente y lo que escribió el equipo.
              </EmptyState>
            </Card>
          )}
        </div>
      </div>
    </>
  );
}

function ConversationPane({ id, onBack, onChange }: { id: string; onBack: () => void; onChange: () => void }) {
  const hotel = useHotel();
  const path = `/h/${hotel.id}/conversations/${id}`;
  const { data: c, error, mutate, reload } = useApi<ConversationDetail>(path);
  usePolling(reload, 4000);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const bottom = useRef<HTMLDivElement>(null);
  const lastId = c?.messages.at(-1)?.id;
  const canReply = hotel.can("inbox:reply");

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: "end" });
  }, [lastId]);

  const unread = c?.unread ?? 0;
  useEffect(() => {
    if (unread > 0) {
      void api(`${path}/read`, { method: "POST" })
        .then(onChange)
        .catch(() => undefined);
    }
  }, [unread, path, onChange]);

  async function send(e?: FormEvent) {
    e?.preventDefault();
    const body = text.trim();
    if (!body) return;
    setSending(true);
    setActionError(null);
    try {
      mutate(await api<ConversationDetail>(`${path}/messages`, { method: "POST", body: { text: body } }));
      setText("");
      onChange();
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      setSending(false);
    }
  }

  async function patch(body: Record<string, unknown>) {
    setActionError(null);
    try {
      mutate(await api<ConversationDetail>(path, { method: "PATCH", body }));
      onChange();
    } catch (err) {
      setActionError(errorMessage(err));
    }
  }

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void send();
    }
  };

  if (error) return <Alert tone="error">{error.message}</Alert>;
  if (!c) return <Loading />;
  const windowOpen = Boolean(c.windowOpenUntil && new Date(c.windowOpenUntil) > new Date());

  return (
    <Card className="flex flex-col h-[calc(100dvh-170px)] lg:h-[calc(100dvh-140px)] min-h-[480px] overflow-hidden">
      <div className="flex items-center gap-3 px-4 py-3 border-b border-line">
        <button type="button" onClick={onBack} className="lg:hidden -ml-1 p-1.5 rounded-chip hover:bg-brand/6" aria-label="Volver a los chats">
          <ArrowLeft className="size-5" aria-hidden />
        </button>
        <div className="flex-1 min-w-0">
          <p className="font-semibold truncate">{c.contact.name ?? c.contact.phone ?? "Sin nombre"}</p>
          <p className="text-[0.8rem] text-muted truncate">
            {c.contact.name && c.contact.phone ? `${c.contact.phone} · ` : ""}
            {c.mode === "bot" ? "Contesta el agente" : c.botPausedUntil ? `Lo atiende una persona; el agente vuelve a las ${formatTime(c.botPausedUntil, hotel.timezone)}` : "Lo atiende una persona"}
          </p>
        </div>
        {hotel.can("contacts:view") && (
          <ButtonLink href={`${hotel.base}/contactos/${c.contact.id}`} variant="quiet" size="sm" className="hidden sm:inline-flex">
            <BookUser className="size-4" aria-hidden /> Ficha
          </ButtonLink>
        )}
        {canReply &&
          (c.mode === "bot" ? (
            <Button type="button" variant="ghost" size="sm" onClick={() => patch({ mode: "human" })}>
              <Hand className="size-4" aria-hidden /> Tomar el chat
            </Button>
          ) : (
            <Button type="button" variant="ghost" size="sm" onClick={() => patch({ mode: "bot" })}>
              <Bot className="size-4" aria-hidden /> Devolver al agente
            </Button>
          ))}
      </div>

      <div className="flex-1 overflow-y-auto px-4 py-4 bg-bg/60">
        <ol className="flex flex-col gap-2">
          {c.messages.map((m, i) => (
            <Bubble key={m.id} m={m} showDay={i === 0 || dayOf(c.messages[i - 1]!.sentAt, hotel.timezone) !== dayOf(m.sentAt, hotel.timezone)} timezone={hotel.timezone} />
          ))}
        </ol>
        <div ref={bottom} />
      </div>

      {canReply && (
        <form onSubmit={send} className="border-t border-line p-3 flex flex-col gap-2">
          {actionError && <Alert tone="error">{actionError}</Alert>}
          {!windowOpen ? (
            <p className="text-[0.86rem] text-muted flex items-start gap-2">
              <Clock className="size-4 shrink-0 mt-0.5" aria-hidden />
              Pasaron más de 24 horas desde el último mensaje del huésped. WhatsApp no deja escribirle hasta que vuelva a escribir.
            </p>
          ) : (
            <div className="flex items-end gap-2">
              <Textarea
                aria-label="Mensaje"
                rows={1}
                className="min-h-[46px] max-h-40 flex-1 resize-none"
                placeholder={c.mode === "bot" ? "Escribí para tomar el chat" : "Escribí tu respuesta"}
                value={text}
                maxLength={4096}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={onKey}
              />
              <Button type="submit" loading={sending} disabled={!text.trim()} aria-label="Enviar">
                <Send className="size-4" aria-hidden />
              </Button>
            </div>
          )}
          <div className="flex gap-3 text-[0.8rem]">
            <button type="button" className="text-muted hover:text-ink" onClick={() => patch({ status: c.status === "open" ? "closed" : "open" })}>
              {c.status === "open" ? "Cerrar chat" : "Reabrir chat"}
            </button>
          </div>
        </form>
      )}
    </Card>
  );
}

const dayOf = (iso: string, timeZone: string) => new Date(iso).toLocaleDateString("es-AR", { timeZone });

function Bubble({ m, showDay, timezone }: { m: MessageItem; showDay: boolean; timezone: string }) {
  const mine = m.direction === "out";
  const who = m.author === "agent" ? <Bot className="size-3.5" aria-hidden /> : m.author === "hotel_app" ? <Smartphone className="size-3.5" aria-hidden /> : null;
  return (
    <>
      {showDay && (
        <li className="self-center my-2">
          <Pill tone="soft">{new Date(m.sentAt).toLocaleDateString("es-AR", { timeZone: timezone, weekday: "long", day: "numeric", month: "long" })}</Pill>
        </li>
      )}
      <li className={cn("max-w-[85%] sm:max-w-[75%] flex flex-col", mine ? "self-end items-end" : "self-start items-start")}>
        {mine && m.authorName && (
          <span className="text-[0.74rem] text-soft mb-0.5 inline-flex items-center gap-1">
            {who} {m.authorName}
          </span>
        )}
        <div
          className={cn(
            "rounded-[14px] px-3.5 py-2 text-[0.93rem] leading-snug whitespace-pre-wrap break-words shadow-card",
            mine ? (m.author === "agent" ? "bg-brand/10 border border-brand/15" : "bg-lime/60") : "bg-surface border border-line",
          )}
        >
          {m.text ?? <span className="italic text-muted">{typeLabel(m.type)}</span>}
          {m.text && m.type !== "text" && <span className="block text-[0.76rem] text-muted mt-1">{typeLabel(m.type)}</span>}
        </div>
        <span className="text-[0.72rem] text-soft mt-0.5 inline-flex items-center gap-1" title={formatDateTime(m.sentAt, timezone)}>
          {formatTime(m.sentAt, timezone)}
          {mine && <StatusIcon status={m.status} />}
        </span>
        {m.status === "failed" && (
          <span className="text-[0.76rem] text-error-ink inline-flex items-center gap-1">
            <TriangleAlert className="size-3.5" aria-hidden /> No se pudo enviar{m.error ? `: ${m.error}` : ""}
          </span>
        )}
      </li>
    </>
  );
}

function StatusIcon({ status }: { status: MessageItem["status"] }) {
  if (status === "queued") return <Clock className="size-3" aria-label="Enviando" />;
  if (status === "sent") return <Check className="size-3" aria-label="Enviado" />;
  if (status === "delivered") return <CheckCheck className="size-3" aria-label="Entregado" />;
  if (status === "read") return <CheckCheck className="size-3 text-brand" aria-label="Leído" />;
  return null;
}

const typeLabel = (t: string) =>
  ({ image: "Foto", audio: "Audio", video: "Video", document: "Documento", sticker: "Sticker", location: "Ubicación", contacts: "Contacto" })[t] ?? "Mensaje";
