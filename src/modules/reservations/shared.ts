/**
 * Peças comuns aos serviços de reserva (balcão, mover/cancelar, bloqueios, pagamentos):
 * erros de domínio, a trava da linha da reserva, os status que aceitam mudança e os
 * validadores Zod de data e de texto opcional.
 */
import { z } from 'zod';

import type { ReservationStatus } from '@/generated/prisma/enums';
import { diffDays, parseLocalDate, type LocalDate } from '@/lib/dates';
import { NotFoundError } from '@/server/auth/errors';
import type { TenantTx } from '@/server/db/tenant';

import { isDeadlock, isTransactionTimeout } from './pg-errors';

/** Teto de noites por estadia: evita um orçamento de milhares de noites por engano. */
export const MAX_NIGHTS = 365;

export class MinStayError extends Error {
  readonly code = 'MIN_STAY' as const;
  constructor(readonly minStay: number) {
    super(`Estadia mínima de ${minStay} noites nessas datas.`);
    this.name = 'MinStayError';
  }
}

/**
 * O Postgres abortou a transação por deadlock (40P01). Com `lockRooms` sobre todos os
 * quartos antes de qualquer escrita isso não deveria acontecer; se acontecer, a mensagem é
 * de "tente de novo", não um 500.
 */
export class ReservationConflictError extends Error {
  readonly code = 'RESERVATION_CONFLICT' as const;
  constructor() {
    super('Outra reserva estava sendo gravada nesses quartos ao mesmo tempo. Tente de novo.');
    this.name = 'ReservationConflictError';
  }
}

/** Plano de tarifa desativado não vende noites novas (reserva nova, ou mover para ele). */
export class RatePlanInactiveError extends Error {
  readonly code = 'RATE_PLAN_INACTIVE' as const;
  constructor(readonly ratePlanId: string) {
    super('Este plano de tarifa está desativado e não aceita novas reservas.');
    this.name = 'RatePlanInactiveError';
  }
}

const STATUS_LABEL: Record<ReservationStatus, string> = {
  PENDING: 'pendente',
  CONFIRMED: 'confirmada',
  CHECKED_IN: 'em hospedagem',
  CHECKED_OUT: 'encerrada',
  CANCELLED: 'cancelada',
  NO_SHOW: 'marcada como não comparecimento',
  EXPIRED: 'expirada',
};

/**
 * A reserva não pode ir de `from` para `to` (ou, com `to = null`, não pode ser alterada
 * no status em que está, ex.: mover estadia de reserva cancelada). `reason` troca a frase
 * genérica pelo motivo exato (ex.: "O check-in só pode ser feito a partir de 15/03.").
 */
export class InvalidTransitionError extends Error {
  readonly code = 'INVALID_TRANSITION' as const;
  constructor(
    readonly from: ReservationStatus,
    readonly to: ReservationStatus | null,
    reason?: string,
  ) {
    super(
      reason ??
        (to === null
          ? `Não é possível alterar uma reserva ${STATUS_LABEL[from]}.`
          : from === to
            ? `Esta reserva já está ${STATUS_LABEL[from]}.`
            : `Não é possível mudar uma reserva ${STATUS_LABEL[from]} para ${STATUS_LABEL[to]}.`),
    );
    this.name = 'InvalidTransitionError';
  }
}

/**
 * 40P01 (deadlock) e P2028 (transação interativa estourou o tempo, ex.: fila no lock de
 * quarto) viram `ReservationConflictError` ("tente de novo"); o resto passa intacto.
 */
export function mapConflict(error: unknown): unknown {
  return isDeadlock(error) || isTransactionTimeout(error) ? new ReservationConflictError() : error;
}

/** Roda `run` e troca deadlock/timeout de transação por `ReservationConflictError`. */
export async function mapped<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw mapConflict(error);
  }
}

/** Só reserva ainda não iniciada muda de quarto/datas ou é cancelada. */
export const CHANGEABLE: readonly ReservationStatus[] = ['PENDING', 'CONFIRMED'];

/**
 * Trava a linha da reserva (FOR UPDATE) até o fim da transação: mover e cancelar a mesma
 * reserva ao mesmo tempo se enfileiram, e quem chega depois lê o status já gravado.
 */
export async function lockReservation(tx: TenantTx, tenantId: string, reservationId: string) {
  const rows = await tx.$queryRaw<{ status: ReservationStatus; total: number; code: string }[]>`
    select status::text as status, total, code from reservation
     where id = ${reservationId}::uuid and tenant_id = ${tenantId}::uuid
       for update`;
  const row = rows[0];
  if (!row) throw new NotFoundError();
  return row;
}

export function isLocalDate(s: string): boolean {
  try {
    parseLocalDate(s);
    return true;
  } catch {
    return false;
  }
}

export const localDate = z
  .string()
  .refine(isLocalDate, { message: 'Data inválida (use AAAA-MM-DD).' })
  .transform((s) => s as LocalDate);

/**
 * O refine do objeto roda mesmo com campo inválido (no Zod 4 o issue da data não aborta):
 * data inexistente já foi apontada pelo `localDate`, então aqui não lança.
 */
function withinMaxNights(checkIn: string, checkOut: string): boolean {
  if (!isLocalDate(checkIn) || !isLocalDate(checkOut) || checkOut <= checkIn) return true;
  return diffDays(checkIn as LocalDate, checkOut as LocalDate) <= MAX_NIGHTS;
}

export const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((s) => (s ? s : undefined));

/** Campo de contato opcional: vazio ou só espaços vira `undefined` ANTES de validar o formato. */
export const blankAsMissing = z
  .string()
  .trim()
  .optional()
  .transform((s) => (s ? s : undefined));

interface DateRange {
  checkIn: string;
  checkOut: string;
}
/** Refinos de datas comuns à reserva nova e ao mover (`.refine(...x)`). */
export const checkOutAfterCheckIn: [
  (s: DateRange) => boolean,
  { message: string; path: string[] },
] = [
  (s) => s.checkOut > s.checkIn,
  { message: 'A data de saída deve ser posterior à de entrada.', path: ['checkOut'] },
];
export const notTooLong: [(s: DateRange) => boolean, { message: string; path: string[] }] = [
  (s) => withinMaxNights(s.checkIn, s.checkOut),
  { message: `Uma estadia pode ter no máximo ${MAX_NIGHTS} noites.`, path: ['checkOut'] },
];
