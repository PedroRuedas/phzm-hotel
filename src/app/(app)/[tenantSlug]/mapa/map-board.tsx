'use client';

import { CalendarPlus, Lock } from 'lucide-react';
import Link from 'next/link';
import { useCallback, useMemo, useState } from 'react';

import type { HotelFloorPlan } from '@/brands/floor-plan';
import { Button } from '@/components/ui/button';
import type { MapBar, MapView } from '@/modules/reservations/map-view';

import type { StayRange } from './_lib/drag-math';
import { BarDetails } from './bar-details';
import { BLOCK, shortDate } from './labels';
import { MapFloorPlan } from './map-floor-plan';
import { MapGrid } from './map-grid';
import { MapList } from './map-list';
import { MoveForm } from './move-dialog';
import { Overlay, type Surface, surfaceForViewport } from './overlay';
import { BlockForm, CancelForm } from './panel-forms';

type ReservationBar = MapBar & { reservation: NonNullable<MapBar['reservation']> };

type Panel =
  | { kind: 'details'; bar: MapBar; surface: Surface }
  | { kind: 'move'; bar: ReservationBar; target: StayRange; surface: Surface }
  | { kind: 'cancel'; bar: ReservationBar; surface: Surface }
  | { kind: 'block'; surface: Surface };

function rangeOf(bar: MapBar): StayRange {
  return { roomId: bar.roomId, checkIn: bar.startDate, checkOut: bar.endDate };
}

/** Foco de volta para a barra (grade) ou o item (lista) que abriu o painel. */
function focusBar(occupancyId: string) {
  const all = document.querySelectorAll<HTMLElement>(`[data-occupancy="${occupancyId}"]`);
  // A grade e a lista existem juntas; só uma está visível (a outra tem display: none).
  [...all].find((el) => el.offsetParent !== null)?.focus();
}

/**
 * Estado do mapa no cliente: qual painel está aberto (ficha, mover, cancelar, bloquear) e
 * o destino em prévia, desenhado na grade enquanto o diálogo de mover está aberto.
 */
export function MapBoard({
  tenantSlug,
  view,
  canWrite,
  floorPlan,
}: {
  tenantSlug: string;
  view: MapView;
  canWrite: boolean;
  floorPlan: HotelFloorPlan | null;
}) {
  const [panel, setPanel] = useState<Panel | null>(null);
  const [pendingTarget, setPendingTarget] = useState<StayRange | null>(null);
  const roomName = useMemo(() => new Map(view.rooms.map((r) => [r.id, r.name])), [view.rooms]);

  const close = useCallback(() => {
    setPanel(null);
    setPendingTarget(null);
  }, []);

  const open = useCallback((bar: MapBar, surface: Surface) => {
    setPanel({ kind: 'details', bar, surface });
  }, []);

  const move = useCallback((bar: MapBar, target: StayRange | null, surface: Surface) => {
    if (!bar.reservation) return;
    const t = target ?? rangeOf(bar);
    setPendingTarget(target);
    setPanel({ kind: 'move', bar: bar as ReservationBar, target: t, surface });
  }, []);

  const cancel = useCallback((bar: MapBar, surface: Surface) => {
    if (bar.reservation) setPanel({ kind: 'cancel', bar: bar as ReservationBar, surface });
  }, []);

  const firstDay = view.days.includes(view.today) ? view.today : view.from;
  const occupancyId = panel && panel.kind !== 'block' ? panel.bar.occupancyId : null;
  const returnFocus = occupancyId ? () => focusBar(occupancyId) : undefined;

  return (
    <div className="flex flex-col gap-6">
      {canWrite ? (
        <div className="flex flex-col gap-3 sm:flex-row">
          <Button
            type="button"
            variant="outline"
            onClick={() => setPanel({ kind: 'block', surface: surfaceForViewport() })}
          >
            <Lock aria-hidden="true" strokeWidth={1.75} />
            Bloquear quarto
          </Button>
          <Button asChild variant="outline">
            <Link href={`/${tenantSlug}/reservas/nova`}>
              <CalendarPlus aria-hidden="true" strokeWidth={1.75} />
              Nova reserva
            </Link>
          </Button>
        </div>
      ) : null}

      <div className="hidden lg:block">
        <MapGrid
          tenantSlug={tenantSlug}
          view={view}
          canWrite={canWrite}
          pendingTarget={pendingTarget}
          onOpen={(bar) => open(bar, 'dialog')}
          onDrop={(bar, target) => move(bar, target, 'dialog')}
        />
      </div>
      <div className="lg:hidden">
        <MapList
          key={view.from}
          view={view}
          canWrite={canWrite}
          initialDay={firstDay}
          onMove={(bar) => move(bar, null, 'sheet')}
          onCancel={(bar) => cancel(bar, 'sheet')}
          onOpen={(bar) => open(bar, 'sheet')}
        />
      </div>

      <MapFloorPlan
        tenantSlug={tenantSlug}
        view={view}
        canWrite={canWrite}
        plan={floorPlan}
        referenceDate={firstDay}
      />

      {panel?.kind === 'details' ? (
        <Overlay
          surface={panel.surface}
          title={
            panel.bar.reservation
              ? panel.bar.reservation.guestName
              : BLOCK[panel.bar.block?.kind ?? 'MAINTENANCE'].label
          }
          onClose={close}
          returnFocus={returnFocus}
        >
          <BarDetails
            tenantSlug={tenantSlug}
            bar={panel.bar}
            roomName={roomName.get(panel.bar.roomId) ?? ''}
            canWrite={canWrite}
            onMove={() => move(panel.bar, null, panel.surface)}
            onCancel={() => cancel(panel.bar, panel.surface)}
            onDone={close}
          />
        </Overlay>
      ) : null}

      {panel?.kind === 'move' ? (
        <Overlay
          surface={panel.surface}
          title="Mover reserva"
          description="Confira o preço antes de confirmar. A mudança reprecifica pelas tarifas atuais."
          onClose={close}
          returnFocus={returnFocus}
        >
          <MoveForm
            tenantSlug={tenantSlug}
            bar={panel.bar}
            initial={panel.target}
            rooms={view.rooms}
            onDone={close}
            onTargetChange={panel.surface === 'dialog' ? setPendingTarget : undefined}
          />
        </Overlay>
      ) : null}

      {panel?.kind === 'cancel' ? (
        <Overlay
          surface={panel.surface}
          title="Cancelar reserva"
          onClose={close}
          returnFocus={returnFocus}
        >
          <CancelForm
            tenantSlug={tenantSlug}
            reservationId={panel.bar.reservation.id}
            code={panel.bar.reservation.code}
            summary={`${panel.bar.reservation.guestName}, reserva ${panel.bar.reservation.code}, ${shortDate(panel.bar.startDate)} a ${shortDate(panel.bar.endDate)}`}
            onDone={close}
          />
        </Overlay>
      ) : null}

      {panel?.kind === 'block' ? (
        <Overlay surface={panel.surface} title="Bloquear quarto" onClose={close}>
          <BlockForm
            tenantSlug={tenantSlug}
            rooms={view.rooms}
            preset={{ startDate: firstDay }}
            onDone={close}
          />
        </Overlay>
      ) : null}
    </div>
  );
}
