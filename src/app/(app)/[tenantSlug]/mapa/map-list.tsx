'use client';

import { ChevronLeft, ChevronRight } from 'lucide-react';
import { Tabs } from 'radix-ui';
import { useId, useMemo, useState } from 'react';

import { TextField } from '@/components/form/text-field';
import { Button } from '@/components/ui/button';
import { addDays, type LocalDate } from '@/lib/dates';
import type { MapBar, MapRoom, MapView } from '@/modules/reservations/map-view';

import { dayBuckets } from './_lib/day-buckets';
import { CalendarConflictBadge } from './calendar-conflict-badge';
import { CHANGEABLE, StatusBadge } from './bar-details';
import { BLOCK, balanceLabel, dayLabel, shortDate } from './labels';

interface Actions {
  canWrite: boolean;
  onMove: (bar: MapBar) => void;
  onCancel: (bar: MapBar) => void;
  onOpen: (bar: MapBar) => void;
}

const SHORT_BLOCK = { MAINTENANCE: 'Manutenção', EXTERNAL: 'Calendário externo' } as const;

/** Um item da lista: hóspede (ou bloqueio), quarto, datas, status e as ações em folhas. */
function Item({ bar, room, actions }: { bar: MapBar; room?: MapRoom; actions: Actions }) {
  const r = bar.reservation;
  const dates = `${shortDate(bar.startDate)} a ${shortDate(bar.endDate)}`;
  if (!r) {
    const kind = bar.block?.kind ?? 'MAINTENANCE';
    const Icon = BLOCK[kind].icon;
    return (
      <li className="flex flex-col gap-3 py-4">
        <div className="flex items-start gap-3">
          <Icon aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-muted-foreground" />
          <div className="min-w-0 flex-1">
            <p className="font-medium">{SHORT_BLOCK[kind]}</p>
            <p className="text-sm text-muted-foreground tabular-nums">
              {room ? `Quarto ${room.name}, ` : ''}
              {dates}
              {bar.block?.reason ? `, ${bar.block.reason}` : ''}
            </p>
          </div>
        </div>
        {actions.canWrite && kind === 'MAINTENANCE' ? (
          <Button
            type="button"
            variant="outline"
            data-occupancy={bar.occupancyId}
            onClick={() => actions.onOpen(bar)}
          >
            Ver bloqueio
          </Button>
        ) : null}
      </li>
    );
  }
  const changeable = actions.canWrite && CHANGEABLE.includes(r.status);
  return (
    <li className="flex flex-col gap-3 py-4">
      <div className="flex flex-col gap-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="font-medium">{r.guestName}</p>
          <StatusBadge status={r.status} />
        </div>
        <p className="text-sm text-muted-foreground tabular-nums">
          {room ? `Quarto ${room.name}, ` : ''}
          {dates}, reserva {r.code}, {balanceLabel(r.balance)}
        </p>
      </div>
      <Button
        type="button"
        variant="outline"
        data-occupancy={bar.occupancyId}
        onClick={() => actions.onOpen(bar)}
      >
        Detalhes
        <span className="sr-only">
          {' '}
          da reserva {r.code} de {r.guestName}
        </span>
      </Button>
      {changeable ? (
        <div className="grid grid-cols-2 gap-3">
          <Button type="button" variant="outline" onClick={() => actions.onMove(bar)}>
            Mover
          </Button>
          <Button type="button" variant="destructive" onClick={() => actions.onCancel(bar)}>
            Cancelar
          </Button>
        </div>
      ) : null}
    </li>
  );
}

function Group({
  title,
  empty,
  bars,
  rooms,
  actions,
}: {
  title: string;
  empty: string;
  bars: MapBar[];
  rooms: Map<string, MapRoom>;
  actions: Actions;
}) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="flex flex-col">
      <h2 id={id} className="font-sans text-base font-semibold">
        {title}{' '}
        <span className="font-normal text-muted-foreground tabular-nums">({bars.length})</span>
      </h2>
      {bars.length === 0 ? (
        <p className="py-3 text-sm text-muted-foreground">{empty}</p>
      ) : (
        <ul className="divide-y divide-border">
          {bars.map((bar) => (
            <Item key={bar.occupancyId} bar={bar} room={rooms.get(bar.roomId)} actions={actions} />
          ))}
        </ul>
      )}
    </section>
  );
}

const tabClass =
  'h-11 flex-1 rounded-lg px-3 text-[0.9375rem] font-medium text-muted-foreground data-[state=active]:bg-card data-[state=active]:text-foreground';

/**
 * Celular: o mapa vira listas. "Por dia" (chegadas, hospedados, saídas e bloqueios do dia)
 * e "Por quarto" (o que ocupa cada quarto na janela). Sem arrastar: as ações abrem folhas.
 */
export function MapList({
  view,
  initialDay,
  ...actions
}: Actions & { view: MapView; initialDay: LocalDate }) {
  const [day, setDay] = useState<LocalDate>(initialDay);
  const rooms = useMemo(() => new Map(view.rooms.map((r) => [r.id, r])), [view.rooms]);
  const first = view.days[0]!;
  const last = view.days[view.days.length - 1]!;
  const stays = view.bars.filter((b) => b.reservation);
  const buckets = dayBuckets(stays, day);
  const blocks = view.bars.filter((b) => !b.reservation && b.startDate <= day && b.endDate > day);

  return (
    <Tabs.Root defaultValue="dia" className="flex flex-col gap-5">
      <Tabs.List aria-label="Ver o mapa" className="flex gap-1 rounded-xl bg-secondary p-1">
        <Tabs.Trigger value="dia" className={tabClass}>
          Por dia
        </Tabs.Trigger>
        <Tabs.Trigger value="quarto" className={tabClass}>
          Por quarto
        </Tabs.Trigger>
      </Tabs.List>

      <Tabs.Content value="dia" className="flex flex-col gap-6">
        <div className="flex items-end gap-2">
          <Button
            type="button"
            variant="outline"
            size="icon"
            aria-label="Dia anterior"
            disabled={day <= first}
            onClick={() => setDay(addDays(day, -1))}
          >
            <ChevronLeft aria-hidden="true" />
          </Button>
          <div className="min-w-0 flex-1">
            <TextField
              label="Dia"
              name="dia"
              type="date"
              value={day}
              min={first}
              max={last}
              onChange={(e) => {
                const v = e.target.value;
                if (v >= first && v <= last) setDay(v as LocalDate);
              }}
              className="tabular-nums"
            />
          </div>
          <Button
            type="button"
            variant="outline"
            size="icon"
            aria-label="Próximo dia"
            disabled={day >= last}
            onClick={() => setDay(addDays(day, 1))}
          >
            <ChevronRight aria-hidden="true" />
          </Button>
        </div>
        <p className="-mt-3 text-sm text-muted-foreground">{dayLabel(day)}</p>

        <Group
          title="Chegadas"
          empty="Ninguém chega neste dia."
          bars={buckets.arrivals}
          rooms={rooms}
          actions={actions}
        />
        <Group
          title="Hospedados"
          empty="Nenhum hóspede segue de outro dia."
          bars={buckets.inHouse}
          rooms={rooms}
          actions={actions}
        />
        <Group
          title="Saídas"
          empty="Ninguém sai neste dia."
          bars={buckets.departures}
          rooms={rooms}
          actions={actions}
        />
        {blocks.length > 0 ? (
          <Group title="Bloqueios" empty="" bars={blocks} rooms={rooms} actions={actions} />
        ) : null}
      </Tabs.Content>

      <Tabs.Content value="quarto" className="flex flex-col gap-6">
        <p className="text-sm text-muted-foreground tabular-nums">
          De {shortDate(first)} a {shortDate(last)}.
        </p>
        {view.rooms.map((room) => (
          <RoomGroup key={room.id} room={room} bars={view.bars} actions={actions} />
        ))}
      </Tabs.Content>
    </Tabs.Root>
  );
}

function RoomGroup({
  room,
  bars,
  actions,
}: {
  room: MapRoom;
  bars: readonly MapBar[];
  actions: Actions;
}) {
  const id = useId();
  const mine = bars.filter((b) => b.roomId === room.id);
  return (
    <section aria-labelledby={id} className="flex flex-col">
      <h2 id={id} className="flex items-center gap-1.5 font-sans text-base font-semibold">
        Quarto {room.name}
        <CalendarConflictBadge count={room.calendarConflicts} />
      </h2>
      <p className="text-sm text-muted-foreground">{room.roomTypeName}</p>
      {mine.length === 0 ? (
        <p className="py-3 text-sm text-muted-foreground">Livre em todo o período.</p>
      ) : (
        <ul className="divide-y divide-border">
          {mine.map((bar) => (
            <Item key={bar.occupancyId} bar={bar} actions={actions} />
          ))}
        </ul>
      )}
    </section>
  );
}
