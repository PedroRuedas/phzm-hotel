'use client';

import { CalendarRange, FileText, MoveHorizontal } from 'lucide-react';
import Link from 'next/link';

import { Button } from '@/components/ui/button';
import type { MapBar } from '@/modules/reservations/map-view';

import { BLOCK, CHANNEL, STATUS, balanceLabel, shortDate } from './labels';
import { RemoveBlockForm } from './panel-forms';

export const CHANGEABLE: readonly string[] = ['PENDING', 'CONFIRMED'];

export function StatusBadge({ status }: { status: keyof typeof STATUS }) {
  const tone = STATUS[status];
  const Icon = tone.icon;
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-sm ${tone.className}`}
    >
      <Icon aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
      {tone.label}
    </span>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-2">
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="text-right text-sm font-medium tabular-nums">{children}</dd>
    </div>
  );
}

/** Ficha da barra (reserva ou bloqueio) com as ações que o papel pode fazer. */
export function BarDetails({
  tenantSlug,
  bar,
  roomName,
  canWrite,
  onMove,
  onCancel,
  onDone,
}: {
  tenantSlug: string;
  bar: MapBar;
  roomName: string;
  canWrite: boolean;
  onMove: () => void;
  onCancel: () => void;
  onDone: () => void;
}) {
  const dates = `${shortDate(bar.startDate)} a ${shortDate(bar.endDate)}`;
  const r = bar.reservation;
  if (r) {
    const channel = CHANNEL[r.channel];
    const ChannelIcon = channel.icon;
    const changeable = canWrite && CHANGEABLE.includes(r.status);
    return (
      <div className="flex flex-col gap-5">
        <dl className="divide-y divide-border">
          <Row label="Código">{r.code}</Row>
          <Row label="Quarto">{roomName}</Row>
          <Row label="Datas">{dates}</Row>
          <Row label="Status">
            <StatusBadge status={r.status} />
          </Row>
          <Row label="Canal">
            <span className="inline-flex items-center gap-1.5">
              <ChannelIcon aria-hidden="true" className="size-4" strokeWidth={1.75} />
              {channel.label}
            </span>
          </Row>
          <Row label="Saldo">{balanceLabel(r.balance)}</Row>
        </dl>
        <Button asChild variant="outline" className="w-full sm:w-fit">
          <Link href={`/painel/${tenantSlug}/reservas/${r.code}`}>
            <FileText aria-hidden="true" />
            Abrir ficha
          </Link>
        </Button>
        {changeable ? (
          <div className="flex flex-col gap-3 sm:flex-row sm:justify-end">
            <Button type="button" variant="destructive" onClick={onCancel}>
              Cancelar reserva
            </Button>
            <Button type="button" onClick={onMove}>
              <MoveHorizontal aria-hidden="true" />
              Mover
            </Button>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            {canWrite
              ? 'Reservas já iniciadas ou encerradas não mudam pelo mapa.'
              : 'Seu papel pode ver o mapa, mas não mudar reservas.'}
          </p>
        )}
      </div>
    );
  }

  const kind = bar.block?.kind ?? 'MAINTENANCE';
  return (
    <div className="flex flex-col gap-5">
      <dl className="divide-y divide-border">
        <Row label="Quarto">{roomName}</Row>
        <Row label="Datas">
          <span className="inline-flex items-center gap-1.5">
            <CalendarRange aria-hidden="true" className="size-4" strokeWidth={1.75} />
            {dates}
          </span>
        </Row>
        {bar.block?.reason ? <Row label="Motivo">{bar.block.reason}</Row> : null}
      </dl>
      {kind === 'EXTERNAL' ? (
        <p className="text-sm text-muted-foreground">
          {BLOCK.EXTERNAL.label}: este bloqueio vem de outro canal e sai sozinho na sincronização.
        </p>
      ) : canWrite && bar.block ? (
        <RemoveBlockForm tenantSlug={tenantSlug} blockId={bar.block.id} onDone={onDone} />
      ) : null}
    </div>
  );
}
