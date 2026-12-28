/**
 * Check-in, check-out e não comparecimento (no-show): status, ocupação e auditoria. Check-in e
 * check-out gravam a hora do evento (`checkedInAt`/`checkedOutAt`, o que vai à FNRH) e chamam o
 * `reconcileFnrh` (Fase 5B §5.3.3); ficha incompleta só avisa, nunca bloqueia o check-in.
 *
 * As regras de "pode ou não pode" são funções puras sobre `LifecycleFacts` (status, datas
 * das estadias, hoje e a hora no fuso do hotel, horário de corte): os serviços as aplicam
 * DEPOIS de travar a reserva, e a ficha as usa para mostrar só os botões válidos. Cada
 * recusa é um `InvalidTransitionError` com o motivo em pt-BR.
 */
import { z } from 'zod';

import type { Prisma } from '@/generated/prisma/client';
import type { ReservationStatus } from '@/generated/prisma/enums';
import { addDays, fromDbDate, todayIn, type LocalDate } from '@/lib/dates';
import { formatBRL } from '@/lib/money';
import { recordAudit } from '@/modules/audit/audit';
import { reconcileFnrh } from '@/modules/fnrh/enqueue';
import { markRoomsDirty } from '@/modules/housekeeping/status';
import { getSettings } from '@/modules/settings/settings';
import { ForbiddenError } from '@/server/auth/errors';
import { can } from '@/server/auth/permissions';
import { requireMembership } from '@/server/auth/session';
import { withTenant, type TenantTx } from '@/server/db/tenant';

import { paidByReservation, reservationBalance } from './balance';
import { release, reshape } from './occupancy';
import { cutNights } from './price-breakdown';
import { lockRooms } from './room-lock';
import { InvalidTransitionError, lockReservation, mapped } from './shared';

export interface LifecycleOptions {
  /** Relógio injetável: "hoje" e a hora do corte no fuso do hotel. */
  now?: () => Date;
}

const lifecycleInput = z.object({ reservationId: z.uuid() });
export type LifecycleInput = z.input<typeof lifecycleInput>;

const checkOutInput = lifecycleInput.extend({
  /** Libera a saída com saldo a receber (pendência): só com `refunds.approve`. */
  pendingReason: z.string().trim().min(3).max(200).optional(),
  /** Na saída antecipada, cobrar as noites não usadas (padrão: sim, o total não muda). */
  chargeUnusedNights: z.boolean().default(true),
});
export type CheckOutInput = z.input<typeof checkOutInput>;

export interface CheckOutResult {
  /** A saída encurtou alguma estadia. */
  early: boolean;
  /** Saldo que ficou como pendência (centavos); `null` sem pendência. */
  pending: number | null;
  /** Quanto saiu do total por não cobrar as noites não usadas (centavos). */
  removedAmount: number;
}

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
  /** Saldo pela regra única (total + consumos − pago), em centavos; negativo é crédito. */
  balance: number;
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

/**
 * Por que o check-out não pode ser feito agora; `null` se pode. Saldo a receber bloqueia,
 * a não ser que o gerente libere como pendência (`pending`). Crédito do hóspede não bloqueia.
 */
export function checkOutBlocker(
  f: LifecycleFacts,
  { pending = false }: { pending?: boolean } = {},
): InvalidTransitionError | null {
  if (f.status === 'CONFIRMED') {
    return new InvalidTransitionError(
      f.status,
      'CHECKED_OUT',
      'Faça o check-in antes do check-out.',
    );
  }
  if (f.status !== 'CHECKED_IN') return new InvalidTransitionError(f.status, 'CHECKED_OUT');
  if (f.balance > 0 && !pending) {
    return new InvalidTransitionError(
      f.status,
      'CHECKED_OUT',
      `Falta receber ${formatBRL(f.balance)}. Registre o pagamento ou peça ao gerente para liberar como pendência.`,
    );
  }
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

/**
 * Quartos que ficam sujos no check-out de hoje: os da última noite dormida (a véspera de hoje
 * ou da saída marcada, o que vier antes). Na saída no próprio dia da chegada não há noite
 * dormida: sujam os quartos em que o hóspede entrou hoje. Sem repetição, na ordem das estadias.
 */
export function lastNightRooms(
  stays: readonly { roomId: string; checkIn: LocalDate; checkOut: LocalDate }[],
  today: LocalDate,
): string[] {
  const end = stays.reduce<LocalDate | null>(
    (last, s) => (last === null || s.checkOut > last ? s.checkOut : last),
    null,
  );
  if (end === null) return [];
  const night = addDays(today < end ? today : end, -1);
  const slept = stays.filter((s) => s.checkIn <= night && night < s.checkOut);
  const rooms = slept.length > 0 ? slept : stays.filter((s) => s.checkIn === today);
  return [...new Set(rooms.map((s) => s.roomId))];
}

/**
 * Quanto sai do total se as noites a partir de `today` não forem cobradas: por estadia que
 * ainda não terminou, a soma das noites cortadas do snapshot, nunca acima do total da estadia.
 * Snapshot ilegível não tira nada (não dá para saber o preço das noites).
 */
export function unusedNightsAmount(
  stays: readonly { checkOut: LocalDate; total: number; priceBreakdown: unknown }[],
  today: LocalDate,
): number {
  return stays.reduce((sum, s) => {
    if (today >= s.checkOut) return sum;
    const cut = cutNights(s.priceBreakdown, today);
    return sum + (cut ? Math.min(Math.max(cut.removed, 0), Math.max(s.total, 0)) : 0);
  }, 0);
}

interface StayRow {
  id: string;
  roomId: string;
  checkIn: LocalDate;
  checkOut: LocalDate;
  total: number;
  priceBreakdown: unknown;
}

async function loadStays(tx: TenantTx, tenantId: string, reservationId: string) {
  const rows = await tx.stay.findMany({
    where: { tenantId, reservationId },
    orderBy: [{ checkIn: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      roomId: true,
      checkIn: true,
      checkOut: true,
      total: true,
      priceBreakdown: true,
    },
  });
  return rows.map((s): StayRow => ({
    id: s.id,
    roomId: s.roomId,
    checkIn: fromDbDate(s.checkIn),
    checkOut: fromDbDate(s.checkOut),
    total: s.total,
    priceBreakdown: s.priceBreakdown,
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
    /** Saldo já calculado pelo chamador (`reservationBalance`). */
    balance: number;
  },
): Promise<LifecycleFacts> {
  const { tenantId, status, stays, now, balance } = args;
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
    balance,
  };
}

/**
 * Trava a reserva (FOR UPDATE), lê o status DEPOIS da trava e devolve os fatos: duas
 * mudanças simultâneas (ex.: check-in e no-show) se enfileiram, e a segunda vê a primeira.
 */
async function lockedFacts(tx: TenantTx, tenantId: string, reservationId: string, now: Date) {
  const locked = await lockReservation(tx, tenantId, reservationId);
  const stays = await loadStays(tx, tenantId, reservationId);
  const { balance } = await reservationBalance(tx, tenantId, reservationId);
  const facts = await lifecycleFacts(tx, { tenantId, status: locked.status, stays, now, balance });
  return { locked, stays, facts };
}

function clock(options: LifecycleOptions): Date {
  return (options.now ?? (() => new Date()))();
}

/**
 * Check-in (exige `reservations.write`): `CONFIRMED` → `CHECKED_IN`, a partir do dia da
 * primeira entrada no fuso do hotel e antes da última saída. Grava `checkedInAt`, audita
 * `reservation.checked_in` e recalcula os envios à FNRH (ficha incompleta deixa o envio parado).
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
        data: { status: 'CHECKED_IN', checkedInAt: now },
      });
      await recordAudit(tx, {
        actorUserId: userId,
        action: 'reservation.checked_in',
        entity: 'reservation',
        entityId: reservationId,
        metadata: { code: locked.code, from: locked.status, on: facts.today },
      });
      await reconcileFnrh(tx, tenantId, reservationId, { now });
    }),
  );
}

/**
 * Check-out (exige `reservations.write`): `CHECKED_IN` → `CHECKED_OUT`. Se hoje (fuso do
 * hotel) vem antes da saída de uma estadia, ela termina hoje (`reshape`: as noites
 * seguintes voltam a ser vendáveis e o `checkOut` gravado muda); estadia que nem começou
 * (entrada hoje ou depois) é liberada inteira (`release`).
 *
 * Dinheiro: com `chargeUnusedNights: false`, as noites cortadas saem do `priceBreakdown` e do
 * total da estadia e da reserva ANTES do saldo ser conferido. Saldo a receber recusa, a não
 * ser com `pendingReason` (só `refunds.approve`): o saldo fica em `pendingBalance` até um
 * pagamento zerá-lo. Os quartos da última noite dormida ficam Sujos. Audita
 * `reservation.checked_out` com `early`, `pending` e `removedAmount`.
 */
export async function checkOut(
  headers: Headers,
  tenantSlug: string,
  rawInput: CheckOutInput,
  options: LifecycleOptions = {},
): Promise<CheckOutResult> {
  // Passa no suspenso: o hóspede hospedado precisa sair e acertar a conta (D4).
  const { userId, tenantId, role } = await requireMembership(
    headers,
    tenantSlug,
    'reservations.write',
    {
      allowWhenSuspended: true,
    },
  );
  const { reservationId, pendingReason, chargeUnusedNights } = checkOutInput.parse(rawInput);
  if (pendingReason !== undefined && !can(role, 'refunds.approve')) {
    throw new ForbiddenError('Só o gerente ou o dono pode liberar a saída como pendência.');
  }
  const now = clock(options);
  return mapped(() =>
    withTenant(tenantId, async (tx) => {
      const { locked, stays, facts } = await lockedFacts(tx, tenantId, reservationId, now);
      const { today } = facts;
      const cut = stays.filter((s) => today < s.checkOut);
      const removedAmount = chargeUnusedNights
        ? 0
        : Math.min(unusedNightsAmount(cut, today), Math.max(locked.total, 0));
      const balance = facts.balance - removedAmount;
      const pending = pendingReason !== undefined && balance > 0;
      const blocker = checkOutBlocker({ ...facts, balance }, { pending });
      if (blocker) throw blocker;
      const dirty = lastNightRooms(stays, today);
      // Todos os quartos de uma vez, ordenados, antes de qualquer escrita (sem 40P01).
      await lockRooms(tx, [...cut.map((s) => s.roomId), ...dirty]);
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
        if (!chargeUnusedNights) await dropUnusedNights(tx, tenantId, stay, today);
      }
      const early = cut.length > 0;
      const pendingBalance = pending ? balance : null;
      await tx.reservation.updateMany({
        where: { id: reservationId, tenantId },
        data: {
          status: 'CHECKED_OUT',
          checkedOutAt: now,
          pendingBalance,
          pendingReason: pending ? pendingReason : null,
          ...(removedAmount > 0 ? { total: locked.total - removedAmount } : {}),
        },
      });
      const dirtied = await markRoomsDirty(tx, {
        tenantId,
        roomIds: dirty,
        actorUserId: userId,
        source: 'CHECKOUT',
      });
      await recordAudit(tx, {
        actorUserId: userId,
        action: 'reservation.checked_out',
        entity: 'reservation',
        entityId: reservationId,
        metadata: {
          code: locked.code,
          from: locked.status,
          on: today,
          early,
          shortened,
          released,
          pending: pendingBalance,
          removedAmount,
          dirtied,
        },
      });
      await reconcileFnrh(tx, tenantId, reservationId, { now });
      return { early, pending: pendingBalance, removedAmount };
    }),
  );
}

/** Tira as noites a partir de `today` do snapshot e do total da estadia (nunca negativo). */
async function dropUnusedNights(tx: TenantTx, tenantId: string, stay: StayRow, today: LocalDate) {
  const cut = cutNights(stay.priceBreakdown, today);
  if (!cut || cut.removed <= 0) return;
  await tx.stay.updateMany({
    where: { id: stay.id, tenantId },
    data: {
      priceBreakdown: cut.kept as Prisma.InputJsonValue,
      total: Math.max(stay.total - cut.removed, 0),
    },
  });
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
