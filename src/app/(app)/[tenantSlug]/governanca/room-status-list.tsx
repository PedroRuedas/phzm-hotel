'use client';

import { ArrowRight, LogIn, LogOut, Undo2, Wrench } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import type { HousekeepingStatus } from '@/generated/prisma/enums';
import { nextStatus, previousStatus } from '@/modules/housekeeping/rules';
import type { BoardRoom } from '@/modules/housekeeping/status';

import { setRoomStatusAction } from './actions';

/** Atualização ao vivo: só enquanto a aba está visível. */
const POLL_MS = 15_000;

const GROUPS: { status: HousekeepingStatus; title: string; hint: string }[] = [
  { status: 'DIRTY', title: 'Sujo', hint: 'Esperando limpeza' },
  { status: 'CLEANING', title: 'Limpando', hint: 'Limpeza em andamento' },
  { status: 'MAINTENANCE', title: 'Manutenção', hint: 'Fora de uso até o conserto' },
  { status: 'CLEAN', title: 'Limpo', hint: 'Pronto para receber' },
];

const FORWARD_LABEL: Partial<Record<HousekeepingStatus, string>> = {
  DIRTY: 'Começar a limpar',
  CLEANING: 'Marcar como limpo',
  MAINTENANCE: 'Manutenção concluída (volta para Sujo)',
};

export function RoomStatusList({
  tenantSlug,
  groups,
  canBlockOnMap,
}: {
  tenantSlug: string;
  groups: Record<HousekeepingStatus, BoardRoom[]>;
  canBlockOnMap: boolean;
}) {
  const router = useRouter();
  const busyRoomIds = useRef(new Set<string>());
  const [busyRooms, setBusyRooms] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [maintenanceFor, setMaintenanceFor] = useState<BoardRoom | null>(null);

  useEffect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') router.refresh();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [router]);

  async function change(
    room: BoardRoom,
    to: HousekeepingStatus,
    reason?: string,
  ): Promise<boolean> {
    if (busyRoomIds.current.has(room.roomId)) return false;
    busyRoomIds.current.add(room.roomId);
    setBusyRooms(new Set(busyRoomIds.current));
    const form = new FormData();
    form.set('roomId', room.roomId);
    form.set('to', to);
    if (reason) form.set('reason', reason);
    try {
      const result = await setRoomStatusAction(tenantSlug, null, form);
      setError(result.ok ? null : result.error);
      router.refresh();
      return result.ok;
    } catch {
      setError('Não foi possível atualizar o quarto. Tente novamente.');
      return false;
    } finally {
      busyRoomIds.current.delete(room.roomId);
      setBusyRooms(new Set(busyRoomIds.current));
    }
  }

  return (
    <div className="flex flex-col gap-8">
      <p role="alert" className="text-destructive empty:hidden">
        {error}
      </p>
      {GROUPS.map(({ status, title, hint }) => {
        const rooms = groups[status];
        const heading = (
          <h2 id={`grupo-${status}`} className="inline font-heading text-xl font-semibold">
            {title} <span className="tabular-nums text-muted-foreground">({rooms.length})</span>
          </h2>
        );
        const content = (
          <div className="flex flex-col gap-3">
            <p className="text-sm text-muted-foreground">{hint}</p>
            {rooms.length === 0 ? (
              <p className="text-sm text-muted-foreground">Nenhum quarto aqui.</p>
            ) : (
              <ul className="grid gap-3 sm:grid-cols-2">
                {rooms.map((room) => (
                  <RoomCard
                    key={room.roomId}
                    room={room}
                    status={status}
                    busy={busyRooms.has(room.roomId)}
                    onChange={(to) => change(room, to)}
                    onMaintenance={() => {
                      setError(null);
                      setMaintenanceFor(room);
                    }}
                  />
                ))}
              </ul>
            )}
            {status === 'MAINTENANCE' ? (
              <p className="text-sm text-muted-foreground">
                Manutenção aqui não tira o quarto da venda.
                {canBlockOnMap ? (
                  <>
                    {' '}
                    <Link
                      href={`/${tenantSlug}/mapa`}
                      className="inline-flex min-h-11 items-center text-primary underline underline-offset-4"
                    >
                      Bloquear no mapa
                    </Link>
                  </>
                ) : null}
              </p>
            ) : null}
          </div>
        );
        return status === 'CLEAN' ? (
          <section key={status} aria-labelledby={`grupo-${status}`}>
            <details className="rounded-xl border border-border p-3">
              <summary className="min-h-11 cursor-pointer py-2">{heading}</summary>
              {content}
            </details>
          </section>
        ) : (
          <section key={status} aria-labelledby={`grupo-${status}`} className="flex flex-col gap-3">
            {heading}
            {content}
          </section>
        );
      })}

      {maintenanceFor ? (
        <MaintenanceDialog
          room={maintenanceFor}
          canBlockOnMap={canBlockOnMap}
          tenantSlug={tenantSlug}
          busy={busyRooms.has(maintenanceFor.roomId)}
          error={error}
          onClose={() => setMaintenanceFor(null)}
          onConfirm={async (reason) => {
            if (await change(maintenanceFor, 'MAINTENANCE', reason)) setMaintenanceFor(null);
          }}
        />
      ) : null}
    </div>
  );
}

function RoomCard({
  room,
  status,
  busy,
  onChange,
  onMaintenance,
}: {
  room: BoardRoom;
  status: HousekeepingStatus;
  busy: boolean;
  onChange: (to: HousekeepingStatus) => void;
  onMaintenance: () => void;
}) {
  const next = status === 'MAINTENANCE' ? 'DIRTY' : nextStatus(status);
  const previous = previousStatus(status);
  const forwardLabel = FORWARD_LABEL[status];
  return (
    <li
      aria-busy={busy}
      className="flex flex-col gap-3 rounded-2xl border border-border bg-card p-4 text-card-foreground"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h3 className="font-heading text-lg font-semibold">Quarto {room.name}</h3>
        {room.floor ? (
          <span className="text-sm text-muted-foreground">Andar {room.floor}</span>
        ) : null}
        {room.leavesToday ? (
          <span className="inline-flex items-center gap-1 rounded-full border border-border px-2.5 py-0.5 text-sm font-medium">
            <LogOut aria-hidden="true" className="size-3.5" />
            Sai hoje
          </span>
        ) : null}
        {room.arrivesToday ? (
          <span className="inline-flex items-center gap-1 rounded-full border border-border px-2.5 py-0.5 text-sm font-medium">
            <LogIn aria-hidden="true" className="size-3.5" />
            Chega hoje
          </span>
        ) : null}
      </div>
      {status === 'MAINTENANCE' && room.maintenanceReason ? (
        <p className="text-sm break-words">
          <strong>Motivo:</strong> {room.maintenanceReason}
        </p>
      ) : null}
      {busy ? (
        <p role="status" className="text-sm text-muted-foreground">
          Atualizando quarto…
        </p>
      ) : null}
      {next && forwardLabel ? (
        <Button
          type="button"
          size="lg"
          className="w-full"
          disabled={busy}
          onClick={() => onChange(next)}
        >
          {forwardLabel}
          <ArrowRight aria-hidden="true" data-icon="inline-end" />
        </Button>
      ) : (
        <p className="flex min-h-11 items-center text-base font-medium">Pronto, nada a fazer</p>
      )}
      <div className="flex flex-wrap gap-2">
        {previous ? (
          <Button type="button" variant="ghost" disabled={busy} onClick={() => onChange(previous)}>
            <Undo2 aria-hidden="true" data-icon="inline-start" />
            Voltar
          </Button>
        ) : null}
        {status !== 'MAINTENANCE' ? (
          <Button type="button" variant="ghost" disabled={busy} onClick={onMaintenance}>
            <Wrench aria-hidden="true" data-icon="inline-start" />
            Manutenção
          </Button>
        ) : null}
      </div>
    </li>
  );
}

function MaintenanceDialog({
  room,
  canBlockOnMap,
  tenantSlug,
  busy,
  error,
  onClose,
  onConfirm,
}: {
  room: BoardRoom;
  canBlockOnMap: boolean;
  tenantSlug: string;
  busy: boolean;
  /** Erro da última tentativa: dentro do diálogo, senão o toque parece não ter feito nada. */
  error: string | null;
  onClose: () => void;
  onConfirm: (reason: string) => void;
}) {
  const [reason, setReason] = useState('');
  const valid = reason.trim().length >= 3 && reason.trim().length <= 120;
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Manutenção no quarto {room.name}</DialogTitle>
          <DialogDescription>
            Isso não tira o quarto da venda: só avisa a equipe. Para impedir reservas, bloqueie o
            quarto no mapa.
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (valid) onConfirm(reason.trim());
          }}
        >
          <div className="flex flex-col gap-2">
            <Label htmlFor="motivo-manutencao">O que precisa de conserto?</Label>
            <Input
              id="motivo-manutencao"
              value={reason}
              maxLength={120}
              autoComplete="off"
              placeholder="Ex.: torneira do banheiro vazando"
              onChange={(event) => setReason(event.target.value)}
            />
          </div>
          <p role="alert" className="text-sm text-destructive empty:hidden">
            {error}
          </p>
          <div className="flex flex-col gap-2 sm:flex-row-reverse">
            <Button type="submit" disabled={!valid || busy}>
              {busy ? 'Atualizando…' : 'Marcar em manutenção'}
            </Button>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancelar
            </Button>
            {canBlockOnMap ? (
              <Button asChild variant="ghost">
                <Link href={`/${tenantSlug}/mapa`}>Bloquear no mapa</Link>
              </Button>
            ) : null}
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
