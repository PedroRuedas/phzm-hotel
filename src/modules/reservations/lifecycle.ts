/**
 * Check-in, check-out e não comparecimento (no-show), no mínimo da Fase 3A: só o status,
 * a ocupação e a auditoria. FNRH, pré-check-in e o acerto do folio ficam para a Fase 5.
 *
 * As regras de "pode ou não pode" são funções puras sobre `LifecycleFacts` (status, datas
 * das estadias, hoje e a hora no fuso do hotel, horário de corte): os serviços as aplicam
 * DEPOIS de travar a reserva, e a ficha as usa para mostrar só os botões válidos. Cada
 * recusa é um `InvalidTransitionError` com o motivo em pt-BR.
 */
import { z } from 'zod';

import type { ReservationStatus } from '@/generated/prisma/enums';
import { fromDbDate, todayIn, type LocalDate } from '@/lib/dates';
import { recordAudit } from '@/modules/audit/audit';
import { getSettings } from '@/modules/settings/settings';
import { requireMembership } from '@/server/auth/session';
import { withTenant, type TenantTx } from '@/server/db/tenant';

import { release, reshape } from './occupancy';
import { paidByReservation } from './payments';
import { lockRooms } from './room-lock';
import { InvalidTransitionError, lockReservation, mapped } from './shared';

export interface LifecycleOptions {
  /** Relógio injetável: "hoje" e a hora do corte no fuso do hotel. */
  now?: () => Date;
}

const lifecycleInput = z.object({ reservationId: z.uuid() });
export type LifecycleInput = z.input<typeof lifecycleInput>;

/** O que as regras precisam saber da reserva, já no fuso do hotel. */
export interface LifecycleFacts {
  status: ReservationStatus;
  /** Primeira entrada e última saída das estadias (`null` sem estadia). */
  firstCheckIn: LocalDate | null;
  lastCheckOut: LocalDate | null;
  today: LocalDate;
  /** "HH:MM" agora, no fuso do hotel. */
  time: string;
  /** "HH:MM" das configurações do hotel. */
  noShowCutoffTime: string;
}

/** "15/03". */
function dayMonth(d: LocalDate): string {
  return `${d.slice(8, 10)}/${d.slice(5, 7)}`;
}

/** Hora "HH:MM" (00–23) de `now` no fuso do hotel. */
export function clockIn(timezone: string, now: Date): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const part = (type: 'hour' | 'minute') => parts.find((p) => p.type === type)?.value ?? '00';
  return `${part('hour')}:${part('minute')}`;
}

/** Por que o check-in não pode ser feito agora; `null` se pode. */
export function checkInBlocker(f: LifecycleFacts): InvalidTransitionError | null {
  if (f.status === 'PENDING') {
    return new InvalidTransitionError(
      f.status,
      'CHECKED_IN',
      'Confirme o sinal antes do check-in.',
    );
  }
  if (f.status !== 'CONFIRMED' || !f.firstCheckIn || !f.lastCheckOut) {
    return new InvalidTransitionError(f.status, 'CHECKED_IN');
  }
  if (f.today < f.firstCheckIn) {
    return new InvalidTransitionError(
      f.status,
      'CHECKED_IN',
      `O check-in só pode ser feito a partir de ${dayMonth(f.firstCheckIn)}.`,
    );
  }
  // A última noite já passou: não há estadia para começar. Sobra o no-show ou cancelar.
  if (f.today >= f.lastCheckOut) {
    return new InvalidTransitionError(
      f.status,
      'CHECKED_IN',
      `O período desta reserva já terminou (saída em ${dayMonth(f.lastCheckOut)}). Marque o não comparecimento ou cancele a reserva.`,
    );
  }
  return null;
}

/** Por que o check-out não pode ser feito agora; `null` se pode. */
export function checkOutBlocker(f: LifecycleFacts): InvalidTransitionError | null {
  if (f.status === 'CONFIRMED') {
    return new InvalidTransitionError(
      f.status,
      'CHECKED_OUT',
      'Faça o check-in antes do check-out.',
    );
  }
  if (f.status !== 'CHECKED_IN') return new InvalidTransitionError(f.status, 'CHECKED_OUT');
  return null;
}

/** Por que o não comparecimento não pode ser marcado agora; `null` se pode. */
export function noShowBlocker(f: LifecycleFacts): InvalidTransitionError | null {
  if (f.status === 'CHECKED_IN') {
    return new InvalidTransitionError(
      f.status,
      'NO_SHOW',
      'O hóspede já fez check-in. Não é possível marcar não comparecimento.',
    );
  }
  if (f.status !== 'CONFIRMED' || !f.firstCheckIn) {
    return new InvalidTransitionError(f.status, 'NO_SHOW');
  }
  // "YYYY-MM-DD HH:MM" compara como texto na mesma ordem do tempo.
  if (`${f.today} ${f.time}` < `${f.firstCheckIn} ${f.noShowCutoffTime}`) {
    return new InvalidTransitionError(
      f.status,
      'NO_SHOW',
      `O não comparecimento só pode ser marcado a partir das ${f.noShowCutoffTime} de ${dayMonth(f.firstCheckIn)}.`,
    );
  }
  return null;
}

/** Check-out hoje encurta alguma estadia (a saída marcada ainda não chegou). */
export function isEarlyCheckOut(f: LifecycleFacts): boolean {
  return f.lastCheckOut !== null && f.today < f.lastCheckOut;
}

interface StayRow {
  id: string;
  roomId: string;
  checkIn: LocalDate;
  checkOut: LocalDate;
}

async function loadStays(tx: TenantTx, tenantId: string, reservationId: string) {
  const rows = await tx.stay.findMany({
    where: { tenantId, reservationId },
    orderBy: [{ checkIn: 'asc' }, { id: 'asc' }],
    select: { id: true, roomId: true, checkIn: true, checkOut: true },
  });
  return rows.map((s): StayRow => ({
    id: s.id,
    roomId: s.roomId,
    checkIn: fromDbDate(s.checkIn),
    checkOut: fromDbDate(s.checkOut),
  }));
}

/** Fatos da reserva para as regras, lidos na transação do chamador. */
export async function lifecycleFacts(
  tx: TenantTx,
  args: {
    tenantId: string;
    status: ReservationStatus;
    stays: readonly { checkIn: LocalDate; checkOut: LocalDate }[];
    now: Date;
  },
): Promise<LifecycleFacts> {
  const { tenantId, status, stays, now } = args;
  const tenant = await tx.tenant.findUniqueOrThrow({
    where: { id: tenantId },
    select: { timezone: true },
  });
  const { noShowCutoffTime } = await getSettings(tx, tenantId);
  const ins = stays.map((s) => s.checkIn).sort();
  const outs = stays.map((s) => s.checkOut).sort();
  return {
    status,
    firstCheckIn: ins[0] ?? null,
    lastCheckOut: outs.at(-1) ?? null,
    today: todayIn(tenant.timezone, now),
    time: clockIn(tenant.timezone, now),
    noShowCutoffTime,
  };
}

/**
 * Trava a reserva (FOR UPDATE), lê o status DEPOIS da trava e devolve os fatos: duas
 * mudanças simultâneas (ex.: check-in e no-show) se enfileiram, e a segunda vê a primeira.
 */
async function lockedFacts(tx: TenantTx, tenantId: string, reservationId: string, now: Date) {
  const locked = await lockReservation(tx, tenantId, reservationId);
  const stays = await loadStays(tx, tenantId, reservationId);
  const facts = await lifecycleFacts(tx, { tenantId, status: locked.status, stays, now });
  return { locked, stays, facts };
}

function clock(options: LifecycleOptions): Date {
  return (options.now ?? (() => new Date()))();
}

/**
 * Check-in (exige `reservations.write`): `CONFIRMED` → `CHECKED_IN`, a partir do dia da
 * primeira entrada no fuso do hotel e antes da última saída. Audita `reservation.checked_in`.
 */
export async function checkIn(
  headers: Headers,
  tenantSlug: string,
  rawInput: LifecycleInput,
  options: LifecycleOptions = {},
): Promise<void> {
  const { userId, tenantId } = await requireMembership(headers, tenantSlug, 'reservations.write');
  const { reservationId } = lifecycleInput.parse(rawInput);
  const now = clock(options);
  await mapped(() =>
    withTenant(tenantId, async (tx) => {
      const { locked, facts } = await lockedFacts(tx, tenantId, reservationId, now);
      const blocker = checkInBlocker(facts);
      if (blocker) throw blocker;
      await tx.reservation.updateMany({
        where: { id: reservationId, tenantId },
        data: { status: 'CHECKED_IN' },
      });
      await recordAudit(tx, {
        actorUserId: userId,
        action: 'reservation.checked_in',
        entity: 'reservation',
        entityId: reservationId,
        metadata: { code: locked.code, from: locked.status, on: facts.today },
      });
    }),
  );
}

/**
 * Check-out (exige `reservations.write`): `CHECKED_IN` → `CHECKED_OUT`. Se hoje (fuso do
 * hotel) vem antes da saída de uma estadia, ela termina hoje (`reshape`: as noites
 * seguintes voltam a ser vendáveis e o `checkOut` gravado muda); estadia que nem começou
 * (entrada hoje ou depois) é liberada inteira (`release`). Os valores ficam como estão: o
 * acerto financeiro da saída antecipada é do folio (Fase 5). Audita
 * `reservation.checked_out` com `early`.
 */
export async function checkOut(
  headers: Headers,
  tenantSlug: string,
  rawInput: LifecycleInput,
  options: LifecycleOptions = {},
): Promise<{ early: boolean }> {
  const { userId, tenantId } = await requireMembership(headers, tenantSlug, 'reservations.write');
  const { reservationId } = lifecycleInput.parse(rawInput);
  const now = clock(options);
  return mapped(() =>
    withTenant(tenantId, async (tx) => {
      const { locked, stays, facts } = await lockedFacts(tx, tenantId, reservationId, now);
      const blocker = checkOutBlocker(facts);
      if (blocker) throw blocker;
      const { today } = facts;
      const cut = stays.filter((s) => today < s.checkOut);
      // Todos os quartos de uma vez, ordenados, antes de qualquer escrita (sem 40P01).
      await lockRooms(
        tx,
        cut.map((s) => s.roomId),
      );
      const shortened: { stayId: string; checkOut: LocalDate; newCheckOut: LocalDate }[] = [];
      const released: string[] = [];
      for (const stay of cut) {
        if (today <= stay.checkIn) {
          await release(tx, { tenantId, stayId: stay.id });
          released.push(stay.id);
        } else {
          await reshape(
            tx,
            { tenantId, stayId: stay.id },
            { roomId: stay.roomId, startDate: stay.checkIn, endDate: today },
          );
          shortened.push({ stayId: stay.id, checkOut: stay.checkOut, newCheckOut: today });
        }
      }
      const early = cut.length > 0;
      await tx.reservation.updateMany({
        where: { id: reservationId, tenantId },
        data: { status: 'CHECKED_OUT' },
      });
      await recordAudit(tx, {
        actorUserId: userId,
        action: 'reservation.checked_out',
        entity: 'reservation',
        entityId: reservationId,
        metadata: { code: locked.code, from: locked.status, on: today, early, shortened, released },
      });
      return { early };
    }),
  );
}

/**
 * Não comparecimento (exige `reservations.write`): `CONFIRMED` → `NO_SHOW`, só a partir do
 * horário de corte (`noShowCutoffTime`) do dia da primeira entrada, no fuso do hotel.
 * Libera TODAS as ocupações; os pagamentos ficam (o sinal é retido, sem reembolso). Audita
 * `reservation.no_show` com o valor retido.
 */
export async function markNoShow(
  headers: Headers,
  tenantSlug: string,
  rawInput: LifecycleInput,
  options: LifecycleOptions = {},
): Promise<{ retained: number }> {
  const { userId, tenantId } = await requireMembership(headers, tenantSlug, 'reservations.write');
  const { reservationId } = lifecycleInput.parse(rawInput);
  const now = clock(options);
  return mapped(() =>
    withTenant(tenantId, async (tx) => {
      const { locked, stays, facts } = await lockedFacts(tx, tenantId, reservationId, now);
      const blocker = noShowBlocker(facts);
      if (blocker) throw blocker;
      for (const stay of stays) await release(tx, { tenantId, stayId: stay.id });
      await tx.reservation.updateMany({
        where: { id: reservationId, tenantId },
        data: { status: 'NO_SHOW' },
      });
      const paid = (await paidByReservation(tx, tenantId, [reservationId])).get(reservationId) ?? 0;
      const retained = Math.max(paid, 0);
      await recordAudit(tx, {
        actorUserId: userId,
        action: 'reservation.no_show',
        entity: 'reservation',
        entityId: reservationId,
        metadata: {
          code: locked.code,
          from: locked.status,
          on: facts.today,
          cutoff: facts.noShowCutoffTime,
          retained,
        },
      });
      return { retained };
    }),
  );
}
