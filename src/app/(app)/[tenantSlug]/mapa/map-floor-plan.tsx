'use client';

import {
  BedDouble,
  BrushCleaning,
  CalendarCheck,
  Check,
  Clock3,
  ConciergeBell,
  Footprints,
  Gem,
  KeyRound,
  LockKeyhole,
  Sparkles,
  type LucideIcon,
} from 'lucide-react';
import Link from 'next/link';
import { useMemo, useRef, useState, type ReactNode } from 'react';

import { getArchitecturalLayout, STAIR_WIDTH } from '@/brands/architectural-layout';
import {
  defaultHotelFloors,
  type FloorDefinition,
  type HotelFloorPlan,
  type RoomPosition,
} from '@/brands/floor-plan';
import { isLuxuryRoomType } from '@/components/room-3d/room-variant';
import { Button } from '@/components/ui/button';
import { addDays, type LocalDate } from '@/lib/dates';
import { formatBRL } from '@/lib/money';
import type { MapRoom, MapView } from '@/modules/reservations/map-view';

import {
  getRoomFloorStatuses,
  HOUSEKEEPING_LABELS,
  ROOM_STATUS_LABELS,
  type RoomFloorStatus,
} from './_lib/room-floor-status';
import { BLOCK, CHANNEL, STATUS } from './labels';
import { Overlay, surfaceForViewport, type Surface } from './overlay';
import { BlockForm } from './panel-forms';

const tones = {
  AVAILABLE: { icon: Check, colors: 'border-emerald-600 bg-emerald-50 text-emerald-900' },
  OCCUPIED: { icon: KeyRound, colors: 'border-blue-600 bg-blue-50 text-blue-900' },
  RESERVED: { icon: CalendarCheck, colors: 'border-violet-600 bg-violet-50 text-violet-900' },
  PENDING: { icon: Clock3, colors: 'border-amber-600 bg-amber-50 text-amber-900' },
  DIRTY: { icon: BrushCleaning, colors: 'border-orange-600 bg-orange-50 text-orange-900' },
  CLEANING: { icon: Sparkles, colors: 'border-cyan-600 bg-cyan-50 text-cyan-900' },
  BLOCKED: { icon: LockKeyhole, colors: 'border-rose-600 bg-rose-50 text-rose-900' },
} satisfies Record<RoomFloorStatus, { icon: LucideIcon; colors: string }>;

function dateLabel(date: LocalDate) {
  return date.split('-').reverse().join('/');
}

function RoomFields({ fields }: { fields: readonly (readonly [string, string])[] }) {
  return (
    <dl className="divide-y divide-border">
      {fields.map(([label, value]) => (
        <div key={label} className="flex items-baseline justify-between gap-4 py-1.5 text-sm">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="text-right font-medium tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

type Layout = NonNullable<ReturnType<typeof getArchitecturalLayout>>;

function FloorDrawing({
  layout,
  floor,
  renderRoom,
}: {
  layout: Layout;
  floor: FloorDefinition;
  renderRoom: (position: RoomPosition, wing: string) => ReactNode;
}) {
  const { columns, stairColumn, firstWing, secondWing, secondWingStart } = layout;
  function wingRow(placements: Layout['upper'], row: 2 | 4) {
    return placements.map(({ position, column }) => (
      <div
        key={position.number}
        className="relative flex"
        style={{ gridColumn: column, gridRow: row }}
      >
        {renderRoom(
          position,
          row === 2 || position.side === 'opposite' ? firstWing.label : secondWing.label,
        )}
        <span
          aria-hidden="true"
          className={`pointer-events-none absolute left-2 h-2.5 w-3 border-l border-foreground/55 bg-background ${row === 2 ? '-bottom-1 rounded-tr-full border-t' : '-top-1 rounded-br-full border-b'}`}
        />
      </div>
    ));
  }
  return (
    <div
      role="region"
      tabIndex={0}
      aria-label={`Planta do ${floor.label}`}
      className="overflow-x-auto rounded-lg bg-muted/40 p-3 focus-visible:ring-2 focus-visible:ring-ring"
    >
      <div
        className="grid gap-x-0.5 gap-y-1"
        style={{ gridTemplateColumns: `repeat(${columns}, minmax(6.25rem, 1fr))` }}
      >
        <h4 className="col-span-full row-start-1 text-sm font-semibold">{firstWing.label}</h4>
        {wingRow(layout.upper, 2)}
        <div
          className="flex items-center justify-center gap-2 rounded-sm border border-dashed border-muted-foreground/60 bg-background px-2 text-sm"
          style={{ gridColumn: `${stairColumn} / span ${STAIR_WIDTH}`, gridRow: 2 }}
        >
          <Footprints aria-hidden="true" className="size-4 shrink-0" />
          {layout.stairLabel}
        </div>
        {layout.reception && (
          <div
            className="flex items-center justify-center gap-2 rounded-sm border bg-background text-sm"
            style={{ gridColumn: `${stairColumn + STAIR_WIDTH} / -1`, gridRow: 2 }}
          >
            <ConciergeBell aria-hidden="true" className="size-4" />
            {layout.reception}
          </div>
        )}
        <div className="col-span-full row-start-3 border-y border-dashed border-muted-foreground/50 px-3 py-1 text-xs tracking-wider text-muted-foreground uppercase">
          Corredor central
        </div>
        {wingRow(layout.lower, 4)}
        <h4
          className="text-sm font-semibold"
          style={{ gridColumn: `${secondWingStart} / -1`, gridRow: 5 }}
        >
          {secondWing.label}
        </h4>
      </div>
    </div>
  );
}

export function MapFloorPlan({
  tenantSlug,
  view,
  referenceDate,
  plan,
  canWrite,
}: {
  tenantSlug: string;
  view: MapView;
  referenceDate: LocalDate;
  plan: HotelFloorPlan | null;
  canWrite: boolean;
}) {
  const statuses = useMemo(
    () => getRoomFloorStatuses(view.rooms, view.bars, referenceDate),
    [view.rooms, view.bars, referenceDate],
  );
  const roomsByName = useMemo(
    () => new Map(view.rooms.map((room) => [room.name, room])),
    [view.rooms],
  );
  const floors = useMemo(() => {
    const declared =
      plan?.floors.filter((floor) =>
        floor.wings.some((wing) => wing.rooms.some((pos) => roomsByName.has(pos.number))),
      ) ?? [];
    const mapped = new Set(
      declared.flatMap((floor) =>
        floor.wings.flatMap((wing) => wing.rooms.map((pos) => pos.number)),
      ),
    );
    const extra = view.rooms.filter((room) => !mapped.has(room.name));
    return [
      ...declared,
      ...defaultHotelFloors(extra.map((room) => ({ number: room.name, floor: room.floor }))),
    ];
  }, [plan, roomsByName, view.rooms]);
  const counts = new Map<RoomFloorStatus, number>();
  for (const { status } of statuses.values()) counts.set(status, (counts.get(status) ?? 0) + 1);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const [panel, setPanel] = useState<{
    room: MapRoom;
    location: string;
    surface: Surface;
    blocking: boolean;
  } | null>(null);
  const selected = panel && statuses.get(panel.room.id);
  const stay = selected?.stay;
  const booking = stay?.reservation;
  const block = selected?.block;

  function tile(position: RoomPosition, floor: string, wing: string) {
    const room = roomsByName.get(position.number);
    if (!room)
      return (
        <div
          aria-hidden="true"
          className="min-h-16 w-full rounded-sm border border-dashed border-border"
        />
      );
    const status = statuses.get(room.id)!.status;
    const { icon: Icon, colors } = tones[status];
    const location = wing ? `${floor}, ${wing}` : floor;
    const label = [
      `Quarto ${room.name}`,
      room.roomTypeName,
      location,
      ROOM_STATUS_LABELS[status],
      `Governança: ${HOUSEKEEPING_LABELS[room.housekeepingStatus]}`,
      position.note,
    ]
      .filter(Boolean)
      .join(', ');
    return (
      <button
        type="button"
        aria-haspopup="dialog"
        aria-label={label}
        title={label}
        className={`flex min-h-16 w-full flex-col justify-between gap-1 rounded-sm border-2 p-2 text-left hover:brightness-95 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 ${colors}`}
        onClick={(event) => {
          trigger.current = event.currentTarget;
          setPanel({ room, location, surface: surfaceForViewport(), blocking: false });
        }}
      >
        <span className="flex items-center gap-1 font-semibold tabular-nums">
          {room.name}
          {isLuxuryRoomType(room.roomTypeName, plan ?? undefined) && (
            <Gem aria-hidden="true" className="size-3.5 shrink-0" />
          )}
        </span>
        <span className="flex items-center gap-1 text-xs leading-tight break-words">
          <Icon aria-hidden="true" className="size-3.5 shrink-0" />
          {ROOM_STATUS_LABELS[status]}
        </span>
      </button>
    );
  }

  return (
    <section
      aria-labelledby="floor-plan-title"
      className="min-w-0 space-y-5 rounded-2xl border border-border bg-card p-4 sm:p-6"
    >
      <header className="flex flex-wrap items-baseline justify-between gap-2">
        <h2
          id="floor-plan-title"
          className="flex items-center gap-2 text-2xl font-semibold tracking-tight"
        >
          <BedDouble aria-hidden="true" className="size-5" />
          Planta dos quartos
        </h2>
        <p className="text-sm text-muted-foreground">
          Data de referência · <time dateTime={referenceDate}>{dateLabel(referenceDate)}</time>
        </p>
      </header>
      <ul aria-label="Legenda dos estados" className="flex flex-wrap gap-2">
        {(Object.keys(tones) as RoomFloorStatus[]).map((status) => {
          const { icon: Icon, colors } = tones[status];
          return (
            <li
              key={status}
              className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-1 text-xs ${colors}`}
            >
              <Icon aria-hidden="true" className="size-3.5" />
              {ROOM_STATUS_LABELS[status]}{' '}
              <strong className="tabular-nums">{counts.get(status) ?? 0}</strong>
            </li>
          );
        })}
      </ul>
      {floors.map((floor) => {
        const layout = getArchitecturalLayout(floor);
        return (
          <section key={floor.id} className="min-w-0 space-y-2">
            <h3 className="font-heading text-xl font-semibold">{floor.label}</h3>
            {layout ? (
              <FloorDrawing
                floor={floor}
                layout={layout}
                renderRoom={(pos, wing) => tile(pos, floor.label, wing)}
              />
            ) : (
              floor.wings.map((wing) => (
                <div key={wing.id} className="space-y-2">
                  {wing.id !== 'main' && <h4 className="text-sm font-semibold">{wing.label}</h4>}
                  <div className="grid grid-cols-[repeat(auto-fill,minmax(min(8rem,100%),1fr))] gap-2">
                    {wing.rooms
                      .filter((pos) => roomsByName.has(pos.number))
                      .map((pos) => (
                        <div key={pos.number}>
                          {tile(pos, floor.label, wing.id === 'main' ? '' : wing.label)}
                        </div>
                      ))}
                  </div>
                </div>
              ))
            )}
          </section>
        );
      })}
      {panel && selected && (
        <Overlay
          surface={panel.surface}
          title={panel.blocking ? 'Bloquear quarto' : `Quarto ${panel.room.name}`}
          onClose={() => setPanel(null)}
          returnFocus={() => trigger.current?.focus()}
        >
          {panel.blocking ? (
            <BlockForm
              tenantSlug={tenantSlug}
              rooms={view.rooms}
              preset={{ roomId: panel.room.id, startDate: referenceDate }}
              onDone={() => setPanel(null)}
            />
          ) : (
            <div className="space-y-4">
              <RoomFields
                fields={[
                  ['Categoria', panel.room.roomTypeName],
                  ['Localização', panel.location],
                  ['Estado', ROOM_STATUS_LABELS[selected.status]],
                  ['Governança', HOUSEKEEPING_LABELS[panel.room.housekeepingStatus]],
                ]}
              />
              {stay && booking && (
                <section className="space-y-2">
                  <h3 className="font-semibold">Reserva</h3>
                  <RoomFields
                    fields={[
                      ['Hóspede', booking.guestName],
                      ['Código', booking.code],
                      ['Entrada', dateLabel(stay.startDate)],
                      ['Saída', dateLabel(stay.endDate)],
                      ['Status', STATUS[booking.status].label],
                      ['Canal', CHANNEL[booking.channel].label],
                      ['Saldo', formatBRL(booking.balance)],
                    ]}
                  />
                  <Button asChild variant="outline">
                    <Link href={`/${tenantSlug}/reservas/${booking.code}`}>Abrir ficha</Link>
                  </Button>
                </section>
              )}
              {block?.block && (
                <section>
                  <h3 className="font-semibold">Bloqueio</h3>
                  <RoomFields
                    fields={[
                      ['Tipo', BLOCK[block.block.kind].label],
                      ['Início', dateLabel(block.startDate)],
                      ['Fim', dateLabel(block.endDate)],
                      ['Motivo', block.block.reason || 'Sem motivo informado'],
                    ]}
                  />
                </section>
              )}
              {selected.status === 'AVAILABLE' && canWrite && (
                <div className="flex flex-wrap gap-2">
                  <Button asChild>
                    <Link
                      href={{
                        pathname: `/${tenantSlug}/reservas/nova`,
                        query: {
                          quarto: panel.room.id,
                          de: referenceDate,
                          ate: addDays(referenceDate, 1),
                        },
                      }}
                    >
                      Nova reserva
                    </Link>
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => setPanel({ ...panel, blocking: true })}
                  >
                    Bloquear quarto
                  </Button>
                </div>
              )}
            </div>
          )}
        </Overlay>
      )}
    </section>
  );
}
