"use client";

import {
  leadStageLabels,
  leadStages,
  type ContactDetail,
  type ContactListItem,
  type LeadStage,
} from "@cergo/contracts";
import { GripVertical } from "lucide-react";
import Link from "next/link";
import { useCallback, useRef, useState, type DragEvent } from "react";
import { useHotel } from "@/components/shell";
import { Alert, Pill } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import { formatRelative } from "@/lib/format";
import { stageTone } from "@/lib/labels";
import { qs, usePaged } from "@/lib/use-paged";

type Filters = { q?: string; tag?: string; assigned?: "me" };
type Move = { item: ContactListItem; stage: LeadStage };

/**
 * CRM en modo tablero: una columna por etapa. Las tarjetas se arrastran entre columnas (en el
 * celular, con el selector "Mover a"); el cambio se ve al instante y se guarda en la ficha.
 */
export function CrmBoard({
  filters,
  counts,
  onMoved,
}: {
  filters: Filters;
  counts?: Record<LeadStage, number>;
  onMoved: () => void;
}) {
  const hotel = useHotel();
  const canManage = hotel.can("contacts:manage");
  const [moves, setMoves] = useState<Record<string, Move>>({});
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState<ContactListItem | null>(null);
  const reloaders = useRef(new Map<LeadStage, () => Promise<unknown> | void>());
  const register = useCallback((stage: LeadStage, reload: () => Promise<unknown> | void) => {
    reloaders.current.set(stage, reload);
  }, []);

  async function move(item: ContactListItem, to: LeadStage) {
    const from = moves[item.id]?.stage ?? item.stage;
    if (from === to) return;
    setError(null);
    setMoves((m) => ({ ...m, [item.id]: { item, stage: to } }));
    try {
      await api<ContactDetail>(`/h/${hotel.id}/contacts/${item.id}`, {
        method: "PATCH",
        body: { stage: to },
      });
      await Promise.all([
        reloaders.current.get(from)?.(),
        reloaders.current.get(to)?.(),
        reloaders.current.get(item.stage)?.(),
      ]);
      onMoved();
    } catch (err) {
      setError(
        `No se pudo mover a ${item.name ?? item.phone ?? "este contacto"}: ${errorMessage(err)}`,
      );
    } finally {
      setMoves((m) => {
        const next = { ...m };
        delete next[item.id];
        return next;
      });
    }
  }

  return (
    <>
      {error && (
        <Alert tone="error" className="mb-4">
          {error}
        </Alert>
      )}
      <div className="-mx-4 px-4 sm:mx-0 sm:px-0 overflow-x-auto pb-2">
        <div className="grid grid-flow-col auto-cols-[minmax(260px,85vw)] sm:auto-cols-[minmax(220px,1fr)] gap-4 items-start">
          {leadStages.map((stage) => (
            <Column
              key={stage}
              stage={stage}
              filters={filters}
              count={counts?.[stage]}
              moves={moves}
              canManage={canManage}
              dragging={dragging}
              setDragging={setDragging}
              onMove={move}
              register={register}
            />
          ))}
        </div>
      </div>
    </>
  );
}

function Column({
  stage,
  filters,
  count,
  moves,
  canManage,
  dragging,
  setDragging,
  onMove,
  register,
}: {
  stage: LeadStage;
  filters: Filters;
  count?: number;
  moves: Record<string, Move>;
  canManage: boolean;
  dragging: ContactListItem | null;
  setDragging: (c: ContactListItem | null) => void;
  onMove: (c: ContactListItem, to: LeadStage) => void;
  register: (stage: LeadStage, reload: () => Promise<unknown> | void) => void;
}) {
  const hotel = useHotel();
  const paged = usePaged<ContactListItem>(
    `/h/${hotel.id}/contacts${qs({ ...filters, stage, limit: 30 })}`,
  );
  register(stage, paged.reload);
  const [over, setOver] = useState(false);

  // Lo que se movió y todavía se está guardando se ve ya en su columna nueva.
  const items = [
    ...Object.values(moves)
      .filter((m) => m.stage === stage && !paged.items.some((i) => i.id === m.item.id))
      .map((m) => ({ ...m.item, stage })),
    ...paged.items.filter((i) => !moves[i.id] || moves[i.id]!.stage === stage),
  ];
  const canDrop =
    canManage && dragging !== null && (moves[dragging.id]?.stage ?? dragging.stage) !== stage;

  const onDragOver = (e: DragEvent) => {
    if (!canDrop) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    setOver(true);
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    if (dragging && canDrop) onMove(dragging, stage);
    setDragging(null);
  };

  return (
    <section
      aria-label={leadStageLabels[stage]}
      onDragOver={onDragOver}
      onDragLeave={() => setOver(false)}
      onDrop={onDrop}
      className={cn(
        "rounded-card bg-bg-deep/60 border border-line p-2.5 min-h-[200px] transition-colors",
        over && "border-brand bg-brand/6",
      )}
    >
      <header className="flex items-center justify-between px-1.5 pt-1 pb-2.5">
        <Pill tone={stageTone[stage]}>{leadStageLabels[stage]}</Pill>
        <span className="text-[0.85rem] font-semibold text-soft tabular">
          {count ?? (paged.ready ? items.length : "")}
        </span>
      </header>
      {paged.error && <p className="px-1.5 text-[0.88rem] text-error-ink">{paged.error.message}</p>}
      {!paged.ready && !paged.error && (
        <p className="px-1.5 py-6 text-center text-[0.88rem] text-soft">Cargando…</p>
      )}
      {paged.ready && items.length === 0 && (
        <p className="px-1.5 py-6 text-center text-[0.88rem] text-soft">
          {canDrop ? "Soltalo acá" : "Sin contactos"}
        </p>
      )}
      <ol className="flex flex-col gap-2">
        {items.map((c) => (
          <li key={c.id}>
            <Card
              contact={c}
              canManage={canManage}
              saving={Boolean(moves[c.id])}
              onDragStart={() => setDragging(c)}
              onDragEnd={() => setDragging(null)}
              onMove={onMove}
            />
          </li>
        ))}
      </ol>
      {paged.nextCursor && (
        <button
          type="button"
          onClick={paged.loadMore}
          disabled={paged.loadingMore}
          className="mt-2 w-full rounded-field py-2 text-[0.88rem] font-semibold text-muted hover:text-ink hover:bg-surface"
        >
          {paged.loadingMore ? "Cargando…" : "Ver más"}
        </button>
      )}
    </section>
  );
}

function Card({
  contact: c,
  canManage,
  saving,
  onDragStart,
  onDragEnd,
  onMove,
}: {
  contact: ContactListItem;
  canManage: boolean;
  saving: boolean;
  onDragStart: () => void;
  onDragEnd: () => void;
  onMove: (c: ContactListItem, to: LeadStage) => void;
}) {
  const hotel = useHotel();
  return (
    <div
      draggable={canManage}
      onDragStart={(e) => {
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", c.id);
        onDragStart();
      }}
      onDragEnd={onDragEnd}
      className={cn(
        "group relative rounded-field bg-surface border border-line p-3 shadow-[0_1px_0_rgba(0,0,0,0.03)] hover:border-line-hover",
        canManage && "md:cursor-grab md:active:cursor-grabbing",
        saving && "opacity-60",
      )}
    >
      {canManage && (
        <GripVertical
          className="hidden md:block absolute right-2 top-3 size-4 text-placeholder opacity-0 group-hover:opacity-100"
          aria-hidden
        />
      )}
      <Link
        href={`${hotel.base}/contactos/${c.id}`}
        draggable={false}
        className="block pr-4 font-semibold hover:underline truncate"
      >
        {c.name ?? c.phone ?? "Sin nombre"}
      </Link>
      {c.name && c.phone && <p className="text-[0.82rem] text-muted truncate">{c.phone}</p>}
      {c.interest && (
        <p className="mt-1.5 text-[0.86rem] leading-snug line-clamp-2">{c.interest}</p>
      )}
      {(c.tags.length > 0 || c.openHandoffs > 0) && (
        <div className="mt-2 flex flex-wrap gap-1">
          {c.openHandoffs > 0 && (
            <Pill tone="warn">
              {c.openHandoffs === 1 ? "1 pendiente" : `${c.openHandoffs} pendientes`}
            </Pill>
          )}
          {c.tags.slice(0, 3).map((t) => (
            <Pill key={t}>#{t}</Pill>
          ))}
        </div>
      )}
      <div className="mt-2 flex items-center justify-between gap-2 text-[0.78rem] text-soft">
        <span className="truncate">
          {formatRelative(c.lastSeenAt)}
          {c.assignedTo && ` · ${c.assignedTo.name}`}
        </span>
        {canManage && (
          <select
            aria-label={`Mover a ${c.name ?? c.phone ?? "contacto"} a otra etapa`}
            value=""
            onChange={(e) => e.target.value && onMove(c, e.target.value as LeadStage)}
            className="md:hidden shrink-0 rounded-chip border border-line bg-surface px-1.5 py-0.5 text-[0.78rem] font-semibold text-muted"
          >
            <option value="">Mover a…</option>
            {leadStages
              .filter((s) => s !== c.stage)
              .map((s) => (
                <option key={s} value={s}>
                  {leadStageLabels[s]}
                </option>
              ))}
          </select>
        )}
      </div>
    </div>
  );
}
