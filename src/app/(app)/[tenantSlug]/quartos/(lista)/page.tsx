import { BedDouble, CalendarSync, ChevronDown, CircleOff, Pencil } from 'lucide-react';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';
import { forbidden } from 'next/navigation';

import { redirectIfTermsPending } from '@/app/(app)/[tenantSlug]/_lib/terms-gate';
import { formatBRL } from '@/lib/money';
import { listInventory } from '@/modules/inventory/inventory';
import { can } from '@/server/auth/permissions';
import { getTenantContext, hotelDisplayName } from '@/server/tenant-context';

import { AddRoomForm, EditRoomForm, RoomActiveForm } from '../room-forms';
import { DeleteRoomTypeForm, RoomTypeForm } from '../room-type-form';

export async function generateMetadata({
  params,
}: PageProps<'/[tenantSlug]/quartos'>): Promise<Metadata> {
  const { tenantSlug } = await params;
  const ctx = await getTenantContext(tenantSlug);
  return { title: `Quartos · ${hotelDisplayName(ctx)}` };
}

function capacity(base: number, max: number): string {
  if (base === max) return base === 1 ? '1 pessoa' : `${base} pessoas`;
  return `${base} a ${max} pessoas`;
}

function roomCount(n: number): string {
  return n === 1 ? '1 quarto' : `${n} quartos`;
}

const summaryClass =
  'flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-lg text-[0.9375rem] font-medium text-primary [&::-webkit-details-marker]:hidden';

export default async function RoomsPage({ params }: PageProps<'/[tenantSlug]/quartos'>) {
  const { tenantSlug } = await params;
  const ctx = await getTenantContext(tenantSlug);
  await redirectIfTermsPending(ctx);
  if (!can(ctx.role, 'settings.manage')) forbidden();
  const types = await listInventory(await headers(), tenantSlug);
  const typeOptions = types.map((t) => ({ value: t.id, label: t.name }));

  return (
    <div className="flex flex-col gap-10">
      <header className="flex flex-col gap-1.5">
        <h1 className="text-4xl font-semibold tracking-tight sm:text-5xl">Quartos</h1>
        <p className="text-base text-muted-foreground">
          Os tipos de quarto de {ctx.tenant.name}, com a diária base e as unidades de cada um.
        </p>
      </header>

      {types.length === 0 ? (
        <section className="flex flex-col gap-2 rounded-2xl border border-dashed border-input/60 px-5 py-8 sm:px-8">
          <h2 className="text-2xl font-semibold tracking-tight">Comece pelo primeiro tipo</h2>
          <p className="max-w-xl text-base leading-relaxed text-muted-foreground">
            Um tipo reúne quartos iguais, como “Suíte Mar” ou “Chalé”. Depois de criar, adicione as
            unidades (101, 102…) e ajuste os preços em Tarifas.
          </p>
        </section>
      ) : (
        types.map((type) => {
          const headingId = `tipo-${type.id}`;
          return (
            <section
              key={type.id}
              aria-labelledby={headingId}
              className="flex flex-col gap-6 rounded-2xl border border-border bg-card p-5 sm:p-7"
            >
              <div className="flex flex-col gap-3">
                <h2 id={headingId} className="text-2xl font-semibold tracking-tight">
                  {type.name}
                </h2>
                <dl className="flex flex-wrap gap-x-6 gap-y-1 text-sm text-muted-foreground">
                  <div className="flex gap-1.5">
                    <dt className="sr-only">Ocupação</dt>
                    <dd>{capacity(type.baseOccupancy, type.maxOccupancy)}</dd>
                  </div>
                  <div className="flex gap-1.5">
                    <dt>Diária base</dt>
                    <dd className="font-medium text-foreground tabular-nums">
                      {formatBRL(type.basePrice)}
                    </dd>
                  </div>
                  <div className="flex gap-1.5">
                    <dt className="sr-only">Unidades</dt>
                    <dd className="tabular-nums">{roomCount(type.rooms.length)}</dd>
                  </div>
                </dl>
                <details className="group">
                  <summary className={summaryClass}>
                    <Pencil aria-hidden="true" className="size-4" strokeWidth={1.75} />
                    Editar tipo
                    <ChevronDown
                      aria-hidden="true"
                      className="size-4 transition-transform group-open:rotate-180 motion-reduce:transition-none"
                    />
                  </summary>
                  <div className="flex flex-col gap-6 pt-4">
                    <RoomTypeForm
                      tenantSlug={tenantSlug}
                      label={`Editar ${type.name}`}
                      initial={{
                        id: type.id,
                        name: type.name,
                        description: type.description,
                        basePrice: type.basePrice,
                        baseOccupancy: type.baseOccupancy,
                        maxOccupancy: type.maxOccupancy,
                        extraAdultPrice: type.extraAdultPrice,
                        extraChildPrice: type.extraChildPrice,
                        childMaxAge: type.childMaxAge,
                      }}
                    />
                    <div className="flex flex-col gap-2 border-t border-border pt-5">
                      <p className="text-sm text-muted-foreground">
                        Só dá para excluir um tipo sem quartos e sem regras de preço.
                      </p>
                      <DeleteRoomTypeForm
                        tenantSlug={tenantSlug}
                        roomTypeId={type.id}
                        name={type.name}
                      />
                    </div>
                  </div>
                </details>
              </div>

              <div className="flex flex-col gap-3">
                <h3 className="font-sans text-base font-semibold">Unidades</h3>
                {type.rooms.length === 0 ? (
                  <p className="flex items-center gap-2.5 text-sm text-muted-foreground">
                    <BedDouble aria-hidden="true" className="size-5 shrink-0" strokeWidth={1.75} />
                    Nenhum quarto neste tipo ainda. Adicione o primeiro abaixo.
                  </p>
                ) : (
                  <ul
                    aria-label={`Quartos de ${type.name}`}
                    className="divide-y divide-border border-y border-border"
                  >
                    {type.rooms.map((room) => (
                      <li key={room.id}>
                        <details className="group">
                          <summary className="flex min-h-14 cursor-pointer list-none items-center gap-3 py-2 [&::-webkit-details-marker]:hidden">
                            <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3 gap-y-1">
                              <span className="font-medium tabular-nums">Quarto {room.name}</span>
                              {room.floor ? (
                                <span className="text-sm text-muted-foreground">
                                  Andar {room.floor}
                                </span>
                              ) : null}
                              {room.active ? null : (
                                <span className="inline-flex items-center gap-1.5 rounded-full bg-secondary px-2.5 py-0.5 text-sm text-secondary-foreground">
                                  <CircleOff aria-hidden="true" className="size-3.5" />
                                  Desativado
                                </span>
                              )}
                            </span>
                            <span className="inline-flex items-center gap-1.5 text-sm font-medium text-primary">
                              Editar
                              <ChevronDown
                                aria-hidden="true"
                                className="size-4 transition-transform group-open:rotate-180 motion-reduce:transition-none"
                              />
                            </span>
                          </summary>
                          <div className="flex flex-col gap-5 pt-2 pb-6">
                            <Link
                              href={`/${tenantSlug}/quartos/${room.id}/calendarios`}
                              className="inline-flex min-h-11 w-fit items-center gap-2 text-[0.9375rem] font-medium text-primary underline-offset-4 hover:underline"
                            >
                              <CalendarSync
                                aria-hidden="true"
                                className="size-4"
                                strokeWidth={1.75}
                              />
                              Calendários do quarto {room.name} (Booking, Airbnb)
                            </Link>
                            <EditRoomForm tenantSlug={tenantSlug} room={room} types={typeOptions} />
                            <div className="flex flex-col gap-2 border-t border-border pt-5">
                              <p className="text-sm text-muted-foreground">
                                {room.active
                                  ? 'Um quarto desativado sai do mapa e das vendas. As reservas passadas continuam no histórico.'
                                  : 'Reativado, o quarto volta ao mapa e às vendas.'}
                              </p>
                              <RoomActiveForm tenantSlug={tenantSlug} room={room} />
                            </div>
                          </div>
                        </details>
                      </li>
                    ))}
                  </ul>
                )}
                <AddRoomForm tenantSlug={tenantSlug} roomTypeId={type.id} typeName={type.name} />
              </div>
            </section>
          );
        })
      )}

      <section
        aria-labelledby="novo-tipo-titulo"
        className="flex flex-col gap-5 rounded-2xl border border-border bg-card p-5 sm:p-7"
      >
        <div className="flex flex-col gap-1">
          <h2 id="novo-tipo-titulo" className="text-xl font-semibold tracking-tight">
            Novo tipo de quarto
          </h2>
          <p className="text-sm text-muted-foreground">
            Todo tipo novo já nasce com o plano “Tarifa padrão”, de cancelamento flexível.
          </p>
        </div>
        <RoomTypeForm tenantSlug={tenantSlug} label="Novo tipo de quarto" />
      </section>
    </div>
  );
}
