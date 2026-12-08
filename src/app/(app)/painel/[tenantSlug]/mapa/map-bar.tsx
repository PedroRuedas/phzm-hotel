'use client';

import { useDraggable } from '@dnd-kit/core';
import { cn } from 'cn';
import { memo } from 'react';

import type { MapBar as Bar } from '@/modules/reservations/map-view';

import type { DragMode } from './_lib/drag-math';
import { BLOCK, CHANNEL, STATUS, barName } from './labels';

export interface DragData {
  bar: Bar;
  mode: DragMode;
}

/** Posição na grade, já em linhas/colunas CSS (calculadas por índice de dia). */
export interface BarPlacement {
  row: number;
  colStart: number;
  colEnd: number;
  clippedStart: boolean;
  clippedEnd: boolean;
}

const HATCH =
  'bg-[repeating-linear-gradient(135deg,var(--muted)_0_6px,var(--card)_6px_12px)] border-input text-muted-foreground';

function Handle({ bar, mode, label }: { bar: Bar; mode: 'start' | 'end'; label: string }) {
  const { setNodeRef, listeners, isDragging } = useDraggable({
    id: `${bar.occupancyId}:${mode}`,
    data: { bar, mode } satisfies DragData,
  });
  return (
    <span
      ref={setNodeRef}
      {...listeners}
      aria-hidden="true"
      title={label}
      className={cn(
        'absolute inset-y-1 w-2.5 cursor-ew-resize touch-none rounded-full bg-foreground/25 opacity-0 transition-opacity group-hover/bar:opacity-100',
        mode === 'start' ? 'left-0.5' : 'right-0.5',
        isDragging && 'opacity-100',
      )}
    />
  );
}

/**
 * Barra do mapa: um botão (foco, Enter abre a ficha, nome acessível completo). Reservas
 * que ainda podem mudar arrastam inteiras ou pelas alças das pontas; o teclado usa "Mover"
 * na ficha. Cor por status SEMPRE com ícone e rótulo; saldo pendente = borda tracejada.
 */
export const MapBarView = memo(function MapBarView({
  bar,
  roomName,
  placement,
  movable,
  onOpen,
}: {
  bar: Bar;
  roomName: string;
  placement: BarPlacement;
  movable: boolean;
  onOpen: (bar: Bar) => void;
}) {
  const { setNodeRef, listeners, transform, isDragging } = useDraggable({
    id: `${bar.occupancyId}:move`,
    data: { bar, mode: 'move' } satisfies DragData,
    disabled: !movable,
  });
  const name = barName(bar, roomName);
  const r = bar.reservation;
  const tone = r ? STATUS[r.status] : null;
  const Icon = r ? tone!.icon : BLOCK[bar.block?.kind ?? 'MAINTENANCE'].icon;
  const ChannelIcon = r ? CHANNEL[r.channel].icon : null;
  const owes = Boolean(r && r.balance > 0);

  return (
    <div
      className="group/bar relative min-w-0 self-center"
      style={{
        gridRow: placement.row,
        gridColumn: `${placement.colStart} / ${placement.colEnd}`,
        transform: transform ? `translate3d(${transform.x}px, ${transform.y}px, 0)` : undefined,
        zIndex: isDragging ? 1 : undefined,
      }}
    >
      <button
        ref={setNodeRef}
        type="button"
        {...(movable ? listeners : {})}
        data-occupancy={bar.occupancyId}
        data-kind={r ? 'stay' : 'block'}
        aria-label={name}
        title={name}
        onClick={() => onOpen(bar)}
        className={cn(
          'flex h-10 w-full min-w-0 items-center gap-1.5 overflow-hidden rounded-lg border px-2 text-left text-sm font-medium',
          'motion-safe:transition-[box-shadow,opacity] motion-safe:duration-200',
          r ? tone!.className : HATCH,
          owes && 'border-2 border-dashed',
          placement.clippedStart && 'rounded-l-none border-l-0',
          placement.clippedEnd && 'rounded-r-none border-r-0',
          movable && 'cursor-grab touch-none active:cursor-grabbing',
          isDragging && 'opacity-80 ring-2 ring-foreground/30',
        )}
      >
        <Icon aria-hidden="true" className="size-4 shrink-0" strokeWidth={1.75} />
        <span className="min-w-0 flex-1 truncate">
          {r ? r.guestName : (bar.block?.reason ?? BLOCK[bar.block?.kind ?? 'MAINTENANCE'].label)}
        </span>
        {ChannelIcon ? (
          <ChannelIcon aria-hidden="true" className="size-3.5 shrink-0 opacity-70" />
        ) : null}
      </button>
      {movable && !placement.clippedStart ? (
        <Handle bar={bar} mode="start" label="Arraste para mudar a entrada" />
      ) : null}
      {movable && !placement.clippedEnd ? (
        <Handle bar={bar} mode="end" label="Arraste para mudar a saída" />
      ) : null}
    </div>
  );
});
