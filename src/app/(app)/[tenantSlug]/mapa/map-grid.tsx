'use client';

import {
  DndContext,
  type DragEndEvent,
  type DragMoveEvent,
  PointerSensor,
  pointerWithin,
  useDndMonitor,
  useDroppable,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import { cn } from 'cn';
import { useRouter } from 'next/navigation';
import { memo, useCallback, useMemo, useRef, useState } from 'react';

import type { LocalDate } from '@/lib/dates';
import type { MapBar, MapRoom, MapView } from '@/modules/reservations/map-view';

import {
  applyDrag,
  barSpan,
  columnsFromPixels,
  rangeFromCells,
  sameRange,
  type StayRange,
} from './_lib/drag-math';
import { CHANGEABLE } from './bar-details';
import { CalendarConflictBadge } from './calendar-conflict-badge';
import { dragAccessibility } from './drag-a11y';
import { weekdayShort, shortDate } from './labels';
import { type BarPlacement, type DragData, MapBarView } from './map-bar';

/** Pixels que separam um clique de um arrastar (o mesmo limiar do sensor do dnd-kit). */
const CLICK_SLOP = 6;

/** Coluna 1 = nomes dos quartos; depois, 2 meias-colunas por dia. */
const FIRST = 2;

type Row =
  { kind: 'type'; name: string; row: number } | { kind: 'room'; room: MapRoom; row: number };

function layoutRows(rooms: readonly MapRoom[]): { rows: Row[]; rowOf: Map<string, number> } {
  const rows: Row[] = [];
  const rowOf = new Map<string, number>();
  let row = 2; // linha 1 = cabeçalho dos dias
  let type: string | null = null;
  for (const room of rooms) {
    if (room.roomTypeId !== type) {
      type = room.roomTypeId;
      rows.push({ kind: 'type', name: room.roomTypeName, row: row++ });
    }
    rowOf.set(room.id, row);
    rows.push({ kind: 'room', room, row: row++ });
  }
  return { rows, rowOf };
}

/** Faixa de um quarto: alvo do arrastar (droppable) e da seleção de datas vazias. */
const Lane = memo(function Lane({
  room,
  row,
  days,
  onPointerDown,
}: {
  room: MapRoom;
  row: number;
  days: number;
  onPointerDown?: (room: MapRoom, row: number, event: React.PointerEvent<HTMLDivElement>) => void;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: room.id });
  return (
    <div
      ref={setNodeRef}
      data-lane={room.name}
      data-lane-id={room.id}
      onPointerDown={onPointerDown ? (e) => onPointerDown(room, row, e) : undefined}
      className={cn(
        'h-14 border-b border-border touch-none',
        onPointerDown && 'cursor-cell',
        isOver && 'bg-accent/40',
      )}
      style={{
        gridRow: row,
        gridColumn: `${FIRST} / -1`,
        backgroundImage: 'linear-gradient(to right, var(--border) 1px, transparent 1px)',
        backgroundSize: `calc(100% / ${days}) 100%`,
      }}
    />
  );
});

function Outline({ placement, label }: { placement: BarPlacement; label: string }) {
  return (
    <div
      aria-hidden="true"
      title={label}
      className="pointer-events-none h-10 self-center rounded-lg border-2 border-dashed border-foreground/50 bg-foreground/5"
      style={{
        gridRow: placement.row,
        gridColumn: `${placement.colStart} / ${placement.colEnd}`,
      }}
    />
  );
}

interface Geometry {
  from: LocalDate;
  days: number;
  rowOf: Map<string, number>;
}

function placementOf(g: Geometry, range: StayRange): BarPlacement | null {
  const row = g.rowOf.get(range.roomId);
  const span = barSpan(g.from, g.days, range.checkIn, range.checkOut);
  if (!row || !span) return null;
  return {
    row,
    colStart: FIRST + span.start,
    colEnd: FIRST + span.end,
    clippedStart: span.clippedStart,
    clippedEnd: span.clippedEnd,
  };
}

/** Destino do arrastar em dias e quarto: a única conversão de pixels fica aqui. */
function dropTarget(event: DragMoveEvent | DragEndEvent, days: number): StayRange | null {
  const data = event.active.data.current as DragData | undefined;
  if (!data) return null;
  // Barra inteira solta fora de qualquer quarto: é desistência, não "mesmo quarto".
  if (data.mode === 'move' && !event.over) return null;
  const lane = document.querySelector<HTMLElement>(`[data-lane-id="${data.bar.roomId}"]`);
  const dayWidth = (lane?.getBoundingClientRect().width ?? 0) / days;
  const target = applyDrag(
    { roomId: data.bar.roomId, checkIn: data.bar.startDate, checkOut: data.bar.endDate },
    {
      mode: data.mode,
      deltaDays: columnsFromPixels(event.delta.x, dayWidth),
      ...(event.over ? { roomId: String(event.over.id) } : {}),
    },
  );
  const original = {
    roomId: data.bar.roomId,
    checkIn: data.bar.startDate,
    checkOut: data.bar.endDate,
  };
  return sameRange(target, original) ? null : target;
}

/** Contorno ao vivo enquanto arrasta (estado só aqui: a grade não re-renderiza). */
function DragGhost({ geometry }: { geometry: Geometry }) {
  const [target, setTarget] = useState<StayRange | null>(null);
  useDndMonitor({
    onDragMove: (event) => setTarget(dropTarget(event, geometry.days)),
    onDragEnd: () => setTarget(null),
    onDragCancel: () => setTarget(null),
  });
  const placement = target ? placementOf(geometry, target) : null;
  return placement ? <Outline placement={placement} label="Novo lugar" /> : null;
}

/**
 * Grade do desktop: quartos (agrupados por tipo) × dias, em CSS grid. Cada barra é posta
 * por índice de dia (meias-colunas: do meio do dia de entrada ao meio do de saída), sem
 * estado por célula. Arrastar barra/alça abre o diálogo de mover; arrastar numa faixa
 * vazia abre "Nova reserva" já preenchida.
 */
export function MapGrid({
  tenantSlug,
  view,
  canWrite,
  pendingTarget,
  onOpen,
  onDrop,
}: {
  tenantSlug: string;
  view: MapView;
  canWrite: boolean;
  pendingTarget: StayRange | null;
  onOpen: (bar: MapBar) => void;
  onDrop: (bar: MapBar, target: StayRange) => void;
}) {
  const router = useRouter();
  const days = view.days.length;
  const { rows, rowOf } = useMemo(() => layoutRows(view.rooms), [view.rooms]);
  const geometry = useMemo(() => ({ from: view.from, days, rowOf }), [view.from, days, rowOf]);
  const roomName = useMemo(() => new Map(view.rooms.map((r) => [r.id, r.name])), [view.rooms]);
  const accessibility = useMemo(() => dragAccessibility(roomName), [roomName]);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));
  const justDragged = useRef(false);
  const selection = useRef<HTMLDivElement>(null);

  const open = useCallback(
    (bar: MapBar) => {
      if (!justDragged.current) onOpen(bar);
    },
    [onOpen],
  );

  function onDragEnd(event: DragEndEvent) {
    justDragged.current = true;
    setTimeout(() => (justDragged.current = false), 0);
    const target = dropTarget(event, days);
    const data = event.active.data.current as DragData | undefined;
    if (target && data) onDrop(data.bar, target);
  }

  /** Seleção de datas vazias sem estado React: só um elemento reposicionado. */
  const startSelect = useCallback(
    (room: MapRoom, row: number, event: React.PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      const lane = event.currentTarget;
      const rect = lane.getBoundingClientRect();
      const cell = (x: number) =>
        Math.min(days - 1, Math.max(0, Math.floor(((x - rect.left) / rect.width) * days)));
      const first = cell(event.clientX);
      let last = first;
      // Clique simples não navega: só seleção de 2+ dias ou movimento real do ponteiro.
      const startX = event.clientX;
      const startY = event.clientY;
      let moved = false;
      const box = selection.current!;
      const paint = () => {
        box.style.gridRow = String(row);
        box.style.gridColumn = `${FIRST + 2 * Math.min(first, last)} / ${FIRST + 2 * (Math.max(first, last) + 1)}`;
        box.hidden = false;
      };
      paint();
      lane.setPointerCapture(event.pointerId);
      const move = (e: PointerEvent) => {
        if (Math.hypot(e.clientX - startX, e.clientY - startY) > CLICK_SLOP) moved = true;
        last = cell(e.clientX);
        paint();
      };
      const end = (e: PointerEvent) => {
        lane.removeEventListener('pointermove', move);
        lane.removeEventListener('pointerup', end);
        lane.removeEventListener('pointercancel', end);
        box.hidden = true;
        if (e.type !== 'pointerup' || (first === last && !moved)) return;
        const { checkIn, checkOut } = rangeFromCells(view.from, first, last);
        const qs = new URLSearchParams({ quarto: room.id, de: checkIn, ate: checkOut });
        router.push(`/${tenantSlug}/reservas/nova?${qs.toString()}`);
      };
      lane.addEventListener('pointermove', move);
      lane.addEventListener('pointerup', end);
      lane.addEventListener('pointercancel', end);
    },
    [days, view.from, router, tenantSlug],
  );

  const todayIndex = view.days.indexOf(view.today);
  const minHalf = days > 14 ? '1.375rem' : '1.75rem';
  const pending = pendingTarget ? placementOf(geometry, pendingTarget) : null;

  return (
    <section
      aria-label="Mapa de reservas"
      className="overflow-x-auto rounded-2xl border border-border bg-card"
    >
      <DndContext
        sensors={sensors}
        collisionDetection={pointerWithin}
        onDragEnd={onDragEnd}
        accessibility={accessibility}
      >
        <div
          className="relative isolate grid w-full"
          style={{
            // Largura definida (não max-content): o texto das barras não alarga as colunas.
            minWidth: `calc(7rem + ${2 * days} * ${minHalf})`,
            gridTemplateColumns: `7rem repeat(${2 * days}, minmax(${minHalf}, 1fr))`,
          }}
        >
          {/* Coluna de hoje, sob tudo. */}
          {todayIndex >= 0 ? (
            <div
              aria-hidden="true"
              className="bg-accent/60"
              style={{
                gridRow: `1 / ${rows.length + 2}`,
                gridColumn: `${FIRST + 2 * todayIndex} / span 2`,
              }}
            />
          ) : null}

          <div
            className="sticky left-0 flex items-end border-b border-border bg-card px-3 pb-2 text-sm text-muted-foreground"
            style={{ gridRow: 1, gridColumn: 1 }}
          >
            Quarto
          </div>
          {view.days.map((day, i) => {
            const isToday = i === todayIndex;
            return (
              <div
                key={day}
                className={cn(
                  'flex flex-col items-center border-b border-border py-2 text-xs leading-tight tabular-nums',
                  isToday ? 'font-semibold text-foreground' : 'text-muted-foreground',
                )}
                style={{ gridRow: 1, gridColumn: `${FIRST + 2 * i} / span 2` }}
              >
                <span>{isToday ? 'hoje' : weekdayShort(day)}</span>
                <span>{shortDate(day)}</span>
              </div>
            );
          })}

          {rows.map((r) =>
            r.kind === 'type' ? (
              <div
                key={`type-${r.row}`}
                className="border-b border-border bg-secondary/50 px-3 py-1.5 text-sm font-semibold"
                style={{ gridRow: r.row, gridColumn: '1 / -1' }}
              >
                <span className="sticky left-3">{r.name}</span>
              </div>
            ) : (
              <Lane
                key={r.room.id}
                room={r.room}
                row={r.row}
                days={days}
                onPointerDown={canWrite ? startSelect : undefined}
              />
            ),
          )}

          <div
            ref={selection}
            hidden
            aria-hidden="true"
            className="pointer-events-none my-2 rounded-lg border-2 border-dashed border-primary bg-primary/10"
          />

          {view.bars.map((bar) => {
            const placement = placementOf(geometry, {
              roomId: bar.roomId,
              checkIn: bar.startDate,
              checkOut: bar.endDate,
            });
            if (!placement) return null;
            return (
              <MapBarView
                key={bar.occupancyId}
                bar={bar}
                roomName={roomName.get(bar.roomId) ?? ''}
                placement={placement}
                movable={
                  canWrite &&
                  Boolean(bar.reservation && CHANGEABLE.includes(bar.reservation.status))
                }
                onOpen={open}
              />
            );
          })}

          {pending ? <Outline placement={pending} label="Destino em prévia" /> : null}
          <DragGhost geometry={geometry} />

          {/* Nomes dos quartos por último: ficam por cima das barras ao rolar para o lado. */}
          {rows.map((r) =>
            r.kind === 'room' ? (
              <div
                key={`label-${r.room.id}`}
                className="sticky left-0 flex h-14 items-center gap-1.5 border-r border-b border-border bg-card px-3 text-sm font-medium tabular-nums"
                style={{ gridRow: r.row, gridColumn: 1 }}
              >
                {r.room.name}
                <CalendarConflictBadge count={r.room.calendarConflicts} />
              </div>
            ) : null,
          )}
        </div>
      </DndContext>
    </section>
  );
}
