"use client";

import {
  bookingStatusLabels,
  handoffStatusLabels,
  leadStageLabels,
  leadStages,
  outcomeLabels,
  reasonLabels,
  type ContactActivity,
  type ContactDetail,
  type ContactsMeta,
  type LeadStage,
} from "@cergo/contracts";
import { BellRing, CalendarCheck, Mail, MessageCircle, Phone, PhoneCall, X } from "lucide-react";
import Link from "next/link";
import { use, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { BackLink } from "@/components/list";
import { useHotel } from "@/components/shell";
import { Alert, Button, Card, CardHeader, Field, Input, KeyValue, Loading, PageHeader, Pill, Select, Textarea } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { formatDateTime, formatDay, formatDuration, formatRelative, formatUsd } from "@/lib/format";
import { bookingTone, handoffTone, outcomeTone, stageTone } from "@/lib/labels";
import { useApi } from "@/lib/use-api";

type Form = { name: string; email: string; notes: string };
const toForm = (c: ContactDetail): Form => ({ name: c.name ?? "", email: c.email ?? "", notes: c.notes ?? "" });

export default function ContactDetailPage({ params }: { params: Promise<{ contactId: string }> }) {
  const { contactId } = use(params);
  const hotel = useHotel();
  const path = `/h/${hotel.id}/contacts/${contactId}`;
  const { data: c, error, mutate } = useApi<ContactDetail>(path);
  const [form, setForm] = useState<Form | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const canManage = hotel.can("contacts:manage");

  useEffect(() => {
    if (c && !form) setForm(toForm(c));
  }, [c, form]);

  const original = c ? toForm(c) : null;
  const dirty = Boolean(form && original && (form.name !== original.name || form.email !== original.email || form.notes !== original.notes));

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!form) return;
    setSaving(true);
    setSaveError(null);
    setSaved(false);
    try {
      const updated = await api<ContactDetail>(path, { method: "PATCH", body: { name: form.name.trim(), email: form.email.trim(), notes: form.notes.trim() } });
      mutate(updated);
      setForm(toForm(updated));
      setSaved(true);
    } catch (err) {
      setSaveError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <BackLink href={`${hotel.base}/contactos`}>Contactos</BackLink>
      {error && <Alert tone="error">{error.message}</Alert>}
      {!c && !error && <Loading />}
      {c && (
        <>
          <PageHeader
            eyebrow={`Primer contacto ${formatDateTime(c.firstSeenAt, hotel.timezone)}`}
            title={c.name ?? c.phone ?? "Sin nombre"}
            actions={
              <div className="flex flex-wrap gap-1.5">
                <Pill tone={stageTone[c.stage]}>{leadStageLabels[c.stage]}</Pill>
                {c.openHandoffs > 0 && <Pill tone="warn">{c.openHandoffs === 1 ? "1 pendiente" : `${c.openHandoffs} pendientes`}</Pill>}
                {c.bookings > 0 && <Pill tone="lime">{c.bookings === 1 ? "1 reserva" : `${c.bookings} reservas`}</Pill>}
              </div>
            }
          />
          <div className="grid lg:grid-cols-[1fr_380px] gap-6 items-start">
            <Card className="min-w-0">
              <CardHeader title="Historia" description="Todo lo que pasó con este huésped, de lo más nuevo a lo más viejo." />
              {c.activity.length === 0 ? (
                <p className="p-5 text-soft">Todavía no hay actividad.</p>
              ) : (
                <ol className="divide-y divide-line">
                  {c.activity.map((a) => (
                    <ActivityRow key={`${a.type}-${activityId(a)}`} a={a} base={hotel.base} timezone={hotel.timezone} />
                  ))}
                </ol>
              )}
            </Card>
            <div className="flex flex-col gap-6">
              <Card>
                <CardHeader title="Datos" />
                <dl className="p-5 grid grid-cols-2 gap-5">
                  <KeyValue label="Llamadas"><span className="tabular">{c.calls}</span></KeyValue>
                  <KeyValue label="Reservas"><span className="tabular">{c.bookings}</span></KeyValue>
                </dl>
                <div className="px-5 pb-5 flex flex-wrap gap-x-6 gap-y-2 text-[0.92rem]">
                  {c.phone && (
                    <a href={`tel:${c.phone}`} className="inline-flex items-center gap-1.5 font-semibold text-brand hover:underline">
                      <Phone className="size-4" aria-hidden /> {c.phone}
                    </a>
                  )}
                  {c.email && (
                    <a href={`mailto:${c.email}`} className="inline-flex items-center gap-1.5 font-semibold text-brand hover:underline">
                      <Mail className="size-4" aria-hidden /> {c.email}
                    </a>
                  )}
                </div>
                {c.interest && (
                  <div className="mx-5 mb-5 rounded-lg bg-surface-soft border border-line px-4 py-3">
                    <p className="text-[0.8rem] font-semibold text-muted">Qué busca{c.interestAt ? ` · ${formatRelative(c.interestAt)}` : ""}</p>
                    <p className="text-[0.92rem] mt-0.5">{c.interest}</p>
                  </div>
                )}
              </Card>
              <FollowUp contact={c} path={path} canManage={canManage} onSaved={mutate} />
              <Card>
                <CardHeader title="Ficha" description="Lo que cargues acá no lo pisa el agente." />
                {form && (
                  <form onSubmit={save} className="p-5 flex flex-col gap-4">
                    <Field label="Nombre" optional>
                      {(id) => <Input id={id} value={form.name} disabled={!canManage} maxLength={120} onChange={(e) => setForm({ ...form, name: e.target.value })} />}
                    </Field>
                    <Field label="Mail" optional>
                      {(id) => <Input id={id} type="email" value={form.email} disabled={!canManage} maxLength={200} onChange={(e) => setForm({ ...form, email: e.target.value })} />}
                    </Field>
                    <Field label="Notas" optional hint="Preferencias, pedidos especiales, lo que el equipo tenga que saber.">
                      {(id) => <Textarea id={id} value={form.notes} disabled={!canManage} maxLength={4000} onChange={(e) => setForm({ ...form, notes: e.target.value })} />}
                    </Field>
                    {saveError && <Alert tone="error">{saveError}</Alert>}
                    {saved && !dirty && <Alert tone="success">Cambios guardados.</Alert>}
                    {canManage && (
                      <Button type="submit" loading={saving} disabled={!dirty}>
                        Guardar cambios
                      </Button>
                    )}
                  </form>
                )}
              </Card>
            </div>
          </div>
        </>
      )}
    </>
  );
}

const activityId = (a: ContactActivity) =>
  a.type === "call" ? a.call.id : a.type === "booking" ? a.booking.id : a.type === "handoff" ? a.handoff.id : a.conversation.id;

function ActivityRow({ a, base, timezone }: { a: ContactActivity; base: string; timezone: string }) {
  const hotel = useHotel();
  let icon: ReactNode;
  let title: ReactNode;
  let detail: ReactNode;
  let pill: ReactNode;
  let href: string | null;
  if (a.type === "call") {
    const k = a.call;
    icon = <PhoneCall className="size-4" aria-hidden />;
    title = `Llamada · ${reasonLabels[k.reason]}`;
    detail = k.summary ?? `Duró ${formatDuration(k.durationSecs)}.`;
    pill = <Pill tone={outcomeTone(k.outcome)}>{outcomeLabels[k.outcome]}</Pill>;
    href = hotel.can("calls:view") ? `${base}/llamadas/${k.id}` : null;
  } else if (a.type === "booking") {
    const b = a.booking;
    icon = <CalendarCheck className="size-4" aria-hidden />;
    title = `${b.kind === "quote" ? "Cotización" : "Reserva"} · ${b.roomType ?? "Habitación a definir"}`;
    detail = `${formatDay(b.checkIn)} al ${formatDay(b.checkOut)} · ${formatUsd(b.totalUsd)}`;
    pill = <Pill tone={bookingTone(b.status)}>{bookingStatusLabels[b.status]}</Pill>;
    href = hotel.can("bookings:view") ? `${base}/reservas/${b.id}` : null;
  } else if (a.type === "conversation") {
    const v = a.conversation;
    icon = <MessageCircle className="size-4" aria-hidden />;
    title = "Chat de WhatsApp";
    detail = v.lastPreview;
    pill = v.unread > 0 ? <Pill tone="brand">{v.unread} sin leer</Pill> : v.mode === "human" ? <Pill tone="warn">Con persona</Pill> : null;
    href = hotel.can("inbox:view") ? `${base}/chats?c=${v.id}` : null;
  } else {
    const h = a.handoff;
    icon = <BellRing className="size-4" aria-hidden />;
    title = `Pendiente · ${h.reason}`;
    detail = h.summary;
    pill = <Pill tone={handoffTone(h.status)}>{handoffStatusLabels[h.status]}</Pill>;
    href = hotel.can("handoffs:view") ? `${base}/pendientes/${h.id}` : null;
  }
  const body = (
    <div className="flex gap-3 items-start">
      <span className="mt-0.5 size-8 shrink-0 grid place-items-center rounded-full bg-brand/8 text-brand">{icon}</span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <p className="font-semibold">{title}</p>
          {pill}
        </div>
        {detail && <p className="text-[0.9rem] text-muted mt-0.5 line-clamp-2">{detail}</p>}
        <p className="text-[0.8rem] text-soft mt-0.5">{formatDateTime(a.at, timezone)}</p>
      </div>
    </div>
  );
  return (
    <li>
      {href ? (
        <Link href={href} className="block px-5 py-4 hover:bg-brand/4">
          {body}
        </Link>
      ) : (
        <div className="px-5 py-4">{body}</div>
      )}
    </li>
  );
}

/** Etapa, responsable y etiquetas: se guardan apenas se cambian. */
function FollowUp({ contact: c, path, canManage, onSaved }: { contact: ContactDetail; path: string; canManage: boolean; onSaved: (c: ContactDetail) => void }) {
  const hotel = useHotel();
  const { data: meta } = useApi<ContactsMeta>(`/h/${hotel.id}/contacts/meta`);
  const [newTag, setNewTag] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function patch(body: { stage?: LeadStage; assignedTo?: string | null; tags?: string[] }) {
    setBusy(true);
    setError(null);
    try {
      onSaved(await api<ContactDetail>(path, { method: "PATCH", body }));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  function addTag(e: FormEvent) {
    e.preventDefault();
    const t = newTag.trim().toLowerCase().replace(/^#/, "");
    if (!t || c.tags.includes(t)) return setNewTag("");
    setNewTag("");
    void patch({ tags: [...c.tags, t] });
  }

  return (
    <Card>
      <CardHeader title="Seguimiento" description="La etapa avanza sola cuando cotiza o reserva. Podés cambiarla a mano." />
      <div className="p-5 flex flex-col gap-4">
        <div className="grid grid-cols-2 gap-3">
          <Field label="Etapa">
            {(id) => (
              <Select id={id} value={c.stage} disabled={!canManage || busy} onChange={(e) => void patch({ stage: e.target.value as LeadStage })}>
                {leadStages.map((s) => (
                  <option key={s} value={s}>{leadStageLabels[s]}</option>
                ))}
              </Select>
            )}
          </Field>
          <Field label="A cargo de">
            {(id) => (
              <Select id={id} value={c.assignedTo?.id ?? ""} disabled={!canManage || busy} onChange={(e) => void patch({ assignedTo: e.target.value || null })}>
                <option value="">Nadie</option>
                {c.assignedTo && !meta?.assignees.some((a) => a.id === c.assignedTo!.id) && <option value={c.assignedTo.id}>{c.assignedTo.name}</option>}
                {meta?.assignees.map((a) => (
                  <option key={a.id} value={a.id}>{a.name}</option>
                ))}
              </Select>
            )}
          </Field>
        </div>
        <div>
          <p className="text-[0.85rem] font-semibold mb-1.5">Etiquetas</p>
          <div className="flex flex-wrap gap-1.5 mb-2">
            {c.tags.length === 0 && <span className="text-[0.88rem] text-soft">Sin etiquetas.</span>}
            {c.tags.map((t) => (
              <span key={t} className="inline-flex items-center gap-1 rounded-full bg-bg-deep pl-2.5 pr-1 py-[3px] text-[0.8rem] font-bold text-muted">
                #{t}
                {canManage && (
                  <button
                    type="button"
                    aria-label={`Quitar ${t}`}
                    disabled={busy}
                    onClick={() => void patch({ tags: c.tags.filter((x) => x !== t) })}
                    className="rounded-full p-0.5 hover:bg-line"
                  >
                    <X className="size-3" aria-hidden />
                  </button>
                )}
              </span>
            ))}
          </div>
          {canManage && (
            <form onSubmit={addTag} className="flex gap-2">
              <Input
                aria-label="Nueva etiqueta"
                value={newTag}
                maxLength={40}
                list="contact-tags"
                placeholder="vip, grupo, corporativo…"
                onChange={(e) => setNewTag(e.target.value)}
              />
              <datalist id="contact-tags">
                {meta?.tags.filter((t) => !c.tags.includes(t)).map((t) => <option key={t} value={t} />)}
              </datalist>
              <Button type="submit" variant="ghost" disabled={!newTag.trim() || busy}>
                Sumar
              </Button>
            </form>
          )}
        </div>
        {error && <Alert tone="error">{error}</Alert>}
      </div>
    </Card>
  );
}
