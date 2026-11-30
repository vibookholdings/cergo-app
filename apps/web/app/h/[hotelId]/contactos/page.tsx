"use client";

import {
  leadStageLabels,
  leadStages,
  type ContactListItem,
  type ContactsMeta,
  type LeadStage,
} from "@cergo/contracts";
import { BookUser, Columns3, List as ListIcon, Search } from "lucide-react";
import { useEffect, useState } from "react";
import { CrmBoard } from "@/components/crm-board";
import { FilterBar, List, LoadMore, RowLink } from "@/components/list";
import { useHotel } from "@/components/shell";
import {
  Alert,
  Card,
  EmptyState,
  Field,
  Input,
  Loading,
  PageHeader,
  Pill,
  Select,
  Tabs,
} from "@/components/ui";
import { cn } from "@/lib/cn";
import { formatRelative } from "@/lib/format";
import { stageTone } from "@/lib/labels";
import { useApi } from "@/lib/use-api";
import { useDebounced } from "@/lib/use-debounced";
import { qs, usePaged } from "@/lib/use-paged";

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export default function ContactsPage() {
  const hotel = useHotel();
  const [search, setSearch] = useState("");
  const q = useDebounced(search.trim());
  const [stage, setStage] = useState<LeadStage | "">("");
  const [tag, setTag] = useState("");
  const [mine, setMine] = useState(false);
  const [view, setView] = useState<"board" | "list">("board");
  useEffect(() => {
    try {
      if (localStorage.getItem("cergo.contacts.view") === "list") setView("list");
    } catch {
      // sin almacenamiento: queda el tablero
    }
  }, []);
  const changeView = (v: "board" | "list") => {
    setView(v);
    try {
      localStorage.setItem("cergo.contacts.view", v);
    } catch {
      // no pasa nada
    }
  };
  const meta = useApi<ContactsMeta>(`/h/${hotel.id}/contacts/meta`);
  const assigned = mine ? ("me" as const) : undefined;
  const paged = usePaged<ContactListItem>(
    view === "list" ? `/h/${hotel.id}/contacts${qs({ q, stage, tag, assigned })}` : null,
  );
  const filtered = Boolean(q || stage || tag || mine);

  return (
    <>
      <PageHeader
        title="Contactos"
        description="Cada huésped que habló con el agente, con todo lo que pasó: llamadas, chats, cotizaciones, reservas y pendientes. Se arman solos con el teléfono y avanzan de etapa solos cuando cotizan o reservan."
        actions={
          <Tabs
            value={view}
            onChange={changeView}
            options={[
              {
                value: "board" as const,
                label: (
                  <span className="inline-flex items-center gap-1.5">
                    <Columns3 className="size-4" aria-hidden />
                    Tablero
                  </span>
                ),
              },
              {
                value: "list" as const,
                label: (
                  <span className="inline-flex items-center gap-1.5">
                    <ListIcon className="size-4" aria-hidden />
                    Lista
                  </span>
                ),
              },
            ]}
          />
        }
      />
      <FilterBar>
        {view === "list" && (
          <Tabs
            value={stage}
            onChange={setStage}
            options={[
              { value: "" as const, label: "Todos" },
              ...leadStages.map((s) => ({
                value: s,
                label: (
                  <>
                    {leadStageLabels[s]}
                    {meta.data && (
                      <span className="ml-1.5 tabular text-soft">{meta.data.stages[s]}</span>
                    )}
                  </>
                ),
              })),
            ]}
          />
        )}
        <Field label="Buscar" className="w-full sm:w-[340px]">
          {(id) => (
            <div className="relative">
              <Search
                className="size-4 text-soft absolute left-3 top-1/2 -translate-y-1/2"
                aria-hidden
              />
              <Input
                id={id}
                type="search"
                className="pl-9"
                placeholder="Nombre, teléfono o mail"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
          )}
        </Field>
        {meta.data && meta.data.tags.length > 0 && (
          <Field label="Etiqueta" className="w-[calc(50%-6px)] sm:w-[170px]">
            {(id) => (
              <Select id={id} value={tag} onChange={(e) => setTag(e.target.value)}>
                <option value="">Todas</option>
                {meta.data!.tags.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        )}
        <label className="inline-flex items-center gap-2 h-10 text-[0.9rem] font-semibold cursor-pointer">
          <input
            type="checkbox"
            className="size-4 accent-brand"
            checked={mine}
            onChange={(e) => setMine(e.target.checked)}
          />
          Asignados a mí
        </label>
      </FilterBar>

      {view === "board" && (
        <CrmBoard
          filters={{ q: q || undefined, tag: tag || undefined, assigned }}
          counts={q || tag || mine ? undefined : meta.data?.stages}
          onMoved={() => void meta.reload()}
        />
      )}
      {view === "list" && paged.error && <Alert tone="error">{paged.error.message}</Alert>}
      {view === "list" && !paged.ready && !paged.error && <Loading />}
      {view === "list" && paged.ready && (
        <Card className={cn("transition-opacity", paged.loading && "opacity-60")}>
          {paged.items.length === 0 ? (
            <EmptyState
              icon={<BookUser className="size-5" />}
              title={filtered ? "No hay contactos que coincidan" : "Todavía no hay contactos"}
            >
              {filtered
                ? "Probá con otro filtro o con otra parte del nombre o del teléfono."
                : "Cuando alguien llame o escriba por WhatsApp, su ficha aparece acá."}
            </EmptyState>
          ) : (
            <List>
              {paged.items.map((c) => (
                <RowLink key={c.id} href={`${hotel.base}/contactos/${c.id}`}>
                  <div className="grid gap-x-4 gap-y-1 sm:grid-cols-[1fr_auto] items-start">
                    <div className="min-w-0">
                      <p className="font-semibold">{c.name ?? c.phone ?? "Sin nombre"}</p>
                      <p className="text-[0.88rem] text-muted truncate">
                        {[c.name ? c.phone : null, c.email].filter(Boolean).join(" · ") ||
                          "Sin otros datos"}
                      </p>
                      {c.interest && (
                        <p className="text-[0.88rem] truncate mt-0.5">Busca: {c.interest}</p>
                      )}
                      <p className="text-[0.8rem] text-soft mt-0.5">
                        Último contacto {formatRelative(c.lastSeenAt)} ·{" "}
                        {plural(c.calls, "llamada", "llamadas")}
                        {c.assignedTo && ` · A cargo de ${c.assignedTo.name}`}
                      </p>
                    </div>
                    <div className="flex flex-wrap gap-1.5 sm:justify-end">
                      <Pill tone={stageTone[c.stage]}>{leadStageLabels[c.stage]}</Pill>
                      {c.tags.slice(0, 3).map((t) => (
                        <Pill key={t}>#{t}</Pill>
                      ))}
                      {c.openHandoffs > 0 && (
                        <Pill tone="warn">{plural(c.openHandoffs, "pendiente", "pendientes")}</Pill>
                      )}
                      {c.bookings > 0 && (
                        <Pill tone="lime">{plural(c.bookings, "reserva", "reservas")}</Pill>
                      )}
                    </div>
                  </div>
                </RowLink>
              ))}
            </List>
          )}
        </Card>
      )}
      {view === "list" && <LoadMore {...paged} />}
    </>
  );
}
