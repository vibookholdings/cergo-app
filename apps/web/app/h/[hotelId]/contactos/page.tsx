"use client";

import type { ContactListItem } from "@cergo/contracts";
import { BookUser, Search } from "lucide-react";
import { useState } from "react";
import { FilterBar, List, LoadMore, RowLink } from "@/components/list";
import { useHotel } from "@/components/shell";
import { Alert, Card, EmptyState, Field, Input, Loading, PageHeader, Pill } from "@/components/ui";
import { cn } from "@/lib/cn";
import { formatRelative } from "@/lib/format";
import { useDebounced } from "@/lib/use-debounced";
import { qs, usePaged } from "@/lib/use-paged";

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export default function ContactsPage() {
  const hotel = useHotel();
  const [search, setSearch] = useState("");
  const q = useDebounced(search.trim());
  const paged = usePaged<ContactListItem>(`/h/${hotel.id}/contacts${qs({ q })}`);

  return (
    <>
      <PageHeader
        title="Contactos"
        description="Cada huésped que habló con el agente, con todo lo que pasó: llamadas, cotizaciones, reservas y pendientes. Se arman solos con el teléfono."
      />
      <FilterBar>
        <Field label="Buscar" className="w-full sm:w-[340px]">
          {(id) => (
            <div className="relative">
              <Search className="size-4 text-soft absolute left-3 top-1/2 -translate-y-1/2" aria-hidden />
              <Input id={id} type="search" className="pl-9" placeholder="Nombre, teléfono o mail" value={search} onChange={(e) => setSearch(e.target.value)} />
            </div>
          )}
        </Field>
      </FilterBar>

      {paged.error && <Alert tone="error">{paged.error.message}</Alert>}
      {!paged.ready && !paged.error && <Loading />}
      {paged.ready && (
        <Card className={cn("transition-opacity", paged.loading && "opacity-60")}>
          {paged.items.length === 0 ? (
            <EmptyState icon={<BookUser className="size-5" />} title={q ? "No hay contactos que coincidan" : "Todavía no hay contactos"}>
              {q ? "Probá con otra parte del nombre o del teléfono." : "Cuando alguien llame o deje sus datos, su ficha aparece acá."}
            </EmptyState>
          ) : (
            <List>
              {paged.items.map((c) => (
                <RowLink key={c.id} href={`${hotel.base}/contactos/${c.id}`}>
                  <div className="grid gap-x-4 gap-y-1 sm:grid-cols-[1fr_auto] items-start">
                    <div className="min-w-0">
                      <p className="font-semibold">{c.name ?? c.phone ?? "Sin nombre"}</p>
                      <p className="text-[0.88rem] text-muted truncate">
                        {[c.name ? c.phone : null, c.email].filter(Boolean).join(" · ") || "Sin otros datos"}
                      </p>
                      {c.interest && <p className="text-[0.88rem] truncate mt-0.5">Busca: {c.interest}</p>}
                      <p className="text-[0.8rem] text-soft mt-0.5">
                        Último contacto {formatRelative(c.lastSeenAt)} · {plural(c.calls, "llamada", "llamadas")}
                      </p>
                    </div>
                    <div className="flex flex-wrap gap-1.5 sm:justify-end">
                      {c.openHandoffs > 0 && <Pill tone="warn">{plural(c.openHandoffs, "pendiente", "pendientes")}</Pill>}
                      {c.bookings > 0 && <Pill tone="lime">{plural(c.bookings, "reserva", "reservas")}</Pill>}
                    </div>
                  </div>
                </RowLink>
              ))}
            </List>
          )}
        </Card>
      )}
      <LoadMore {...paged} />
    </>
  );
}
