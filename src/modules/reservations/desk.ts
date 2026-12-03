/**
 * Reserva de balcão (canal DESK): um hóspede, de 1 a 10 estadias, tudo ou nada numa única
 * `withTenant`. Nasce `CONFIRMED` (sinal com prazo é da Fase 3). Preço e política ficam
 * gravados como snapshot: mudar a tarifa depois não altera reservas existentes.
 *
 * Mover/estender uma estadia reprecifica pelas regras ATUAIS (é uma nova venda daquelas
 * noites); a política de cancelamento continua a acordada na reserva. Cancelar libera os
 * quartos e audita (reembolso pela política é da Fase 3).
 */
import { z } from 'zod';

import type { ReservationStatus } from '@/generated/prisma/enums';
import { diffDays, fromDbDate, parseLocalDate, toDbDate, type LocalDate } from '@/lib/dates';
import { recordAudit } from '@/modules/audit/audit';
import { quoteStay, type Quote } from '@/modules/rates/quote';
import { CancellationPolicy, getPricingContext } from '@/modules/rates/rates';
import { NotFoundError } from '@/server/auth/errors';
import { requireMembership } from '@/server/auth/session';
import { withTenant, type TenantTx } from '@/server/db/tenant';

import { generateReservationCode } from './code';
import { RoomInactiveError, occupy, release, reshape } from './occupancy';
import { isDeadlock, isUniqueViolationOn } from './pg-errors';
import { lockRooms } from './room-lock';

/** 1 tentativa + 3 novas se o código sorteado já existir no hotel. */
const CODE_ATTEMPTS = 4;
/** Índice único (tenant_id, code), migration `20261203090000_reservations`. */
const RESERVATION_CODE_UNIQUE = {
  index: 'reservation_tenant_id_code_key',
  fields: ['tenant_id', 'code'],
} as const;
const MAX_STAYS = 10;
/** Teto de noites por estadia: evita um orçamento de milhares de noites por engano. */
const MAX_NIGHTS = 365;

export class MinStayError extends Error {
  readonly code = 'MIN_STAY' as const;
  constructor(readonly minStay: number) {
    super(`Estadia mínima de ${minStay} noites para essas datas.`);
    this.name = 'MinStayError';
  }
}

/** Todas as tentativas sortearam códigos já usados (improvável: 31^6 combinações). */
export class ReservationCodeExhaustedError extends Error {
  readonly code = 'RESERVATION_CODE_EXHAUSTED' as const;
  constructor() {
    super('Não foi possível gerar o código da reserva. Tente de novo.');
    this.name = 'ReservationCodeExhaustedError';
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
 * no status em que está, ex.: mover estadia de reserva cancelada).
 */
export class InvalidTransitionError extends Error {
  readonly code = 'INVALID_TRANSITION' as const;
  constructor(
    readonly from: ReservationStatus,
    readonly to: ReservationStatus | null,
  ) {
    super(
      to === null
        ? `Não é possível alterar uma reserva ${STATUS_LABEL[from]}.`
        : from === to
          ? `Esta reserva já está ${STATUS_LABEL[from]}.`
          : `Não é possível mudar uma reserva ${STATUS_LABEL[from]} para ${STATUS_LABEL[to]}.`,
    );
    this.name = 'InvalidTransitionError';
  }
}

/** 40P01 vira `ReservationConflictError` ("tente de novo"); o resto passa intacto. */
export function mapConflict(error: unknown): unknown {
  return isDeadlock(error) ? new ReservationConflictError() : error;
}

async function mapped<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw mapConflict(error);
  }
}

function isLocalDate(s: string): boolean {
  try {
    parseLocalDate(s);
    return true;
  } catch {
    return false;
  }
}

const localDate = z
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

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((s) => (s ? s : undefined));

interface DateRange {
  checkIn: string;
  checkOut: string;
}
/** Refinos de datas comuns à reserva nova e ao mover (`.refine(...x)`). */
const checkOutAfterCheckIn: [(s: DateRange) => boolean, { message: string; path: string[] }] = [
  (s) => s.checkOut > s.checkIn,
  { message: 'A data de saída deve ser posterior à de entrada.', path: ['checkOut'] },
];
const notTooLong: [(s: DateRange) => boolean, { message: string; path: string[] }] = [
  (s) => withinMaxNights(s.checkIn, s.checkOut),
  { message: `Uma estadia pode ter no máximo ${MAX_NIGHTS} noites.`, path: ['checkOut'] },
];

const stayInput = z
  .object({
    roomId: z.uuid(),
    ratePlanId: z.uuid(),
    checkIn: localDate,
    checkOut: localDate,
    adults: z.number().int().min(1).max(20),
    children: z.number().int().min(0).max(20).default(0),
  })
  .refine(...checkOutAfterCheckIn)
  .refine(...notTooLong);

/** Campo de contato opcional: vazio ou só espaços vira `undefined` ANTES de validar o formato. */
const blankAsMissing = z
  .string()
  .trim()
  .optional()
  .transform((s) => (s ? s : undefined));

const deskInput = z.object({
  guest: z.object({
    name: z.string().trim().min(1).max(120),
    phone: blankAsMissing.pipe(
      z
        .string()
        .regex(/^\+[1-9]\d{7,14}$/, { message: 'Telefone no formato internacional (+5511…).' })
        .optional(),
    ),
    email: blankAsMissing.pipe(z.email().max(254).optional()),
    notes: optionalText(2000),
  }),
  stays: z.array(stayInput).min(1).max(MAX_STAYS),
  notes: optionalText(2000),
});

export type DeskReservationInput = z.input<typeof deskInput>;
type ParsedInput = z.output<typeof deskInput>;

export interface DeskReservationOptions {
  /** Injetável para teste (colisão de código determinística). */
  generateCode?: () => string;
}

interface Priced {
  stay: ParsedInput['stays'][number];
  quote: Quote;
}

/** Trava, confere e precifica tudo antes da primeira escrita. */
async function priceStays(tx: TenantTx, tenantId: string, input: ParsedInput): Promise<Priced[]> {
  const roomIds = input.stays.map((s) => s.roomId);
  // Todos os quartos do grupo de uma vez, ordenados: dois grupos com os mesmos quartos em
  // ordem diferente não se travam mutuamente (40P01).
  await lockRooms(tx, roomIds);
  const rooms = await tx.room.findMany({
    where: { tenantId, id: { in: roomIds } },
    select: { id: true, roomTypeId: true, active: true },
  });
  const byId = new Map(rooms.map((r) => [r.id, r]));
  const plans = await tx.ratePlan.findMany({
    where: { tenantId, id: { in: input.stays.map((s) => s.ratePlanId) } },
    select: { id: true, active: true },
  });
  const inactivePlans = new Set(plans.filter((p) => !p.active).map((p) => p.id));

  const priced: Priced[] = [];
  for (const stay of input.stays) {
    const room = byId.get(stay.roomId);
    if (!room) throw new NotFoundError();
    if (!room.active) throw new RoomInactiveError(room.id);
    // Plano inexistente ou de outro hotel/tipo cai no NotFoundError de getPricingContext.
    if (inactivePlans.has(stay.ratePlanId)) throw new RatePlanInactiveError(stay.ratePlanId);
    // O plano precisa ser do tipo do quarto (senão NotFoundError em getPricingContext).
    const ctx = await getPricingContext(tx, {
      tenantId,
      roomTypeId: room.roomTypeId,
      ratePlanId: stay.ratePlanId,
      checkIn: stay.checkIn,
      checkOut: stay.checkOut,
    });
    const quote = quoteStay({
      ...ctx,
      checkIn: stay.checkIn,
      checkOut: stay.checkOut,
      adults: stay.adults,
      children: stay.children,
    });
    if (quote.minStayViolated) throw new MinStayError(quote.minStay);
    priced.push({ stay, quote });
  }
  return priced;
}

async function book(
  tx: TenantTx,
  args: { tenantId: string; userId: string; code: string; input: ParsedInput },
): Promise<{ reservationId: string; code: string }> {
  const { tenantId, userId, code, input } = args;
  const priced = await priceStays(tx, tenantId, input);

  const first = input.stays[0]!;
  const plan = await tx.ratePlan.findFirst({
    where: { id: first.ratePlanId, tenantId },
    select: { cancellationPolicy: true },
  });
  if (!plan) throw new NotFoundError();
  const policySnapshot = CancellationPolicy.parse(plan.cancellationPolicy);

  const guest = await tx.guest.create({
    data: {
      tenantId,
      name: input.guest.name,
      phone: input.guest.phone ?? null,
      email: input.guest.email ?? null,
      notes: input.guest.notes ?? null,
    },
    select: { id: true },
  });

  const total = priced.reduce((sum, p) => sum + p.quote.total, 0);
  const reservation = await tx.reservation.create({
    data: {
      tenantId,
      code,
      guestId: guest.id,
      channel: 'DESK',
      status: 'CONFIRMED',
      total,
      policySnapshot,
      notes: input.notes ?? null,
      createdByUserId: userId,
    },
    select: { id: true },
  });

  // Contrato de `occupy`: a estadia existe antes, com quarto e datas idênticos.
  for (const { stay, quote } of priced) {
    const created = await tx.stay.create({
      data: {
        tenantId,
        reservationId: reservation.id,
        roomId: stay.roomId,
        ratePlanId: stay.ratePlanId,
        checkIn: toDbDate(stay.checkIn),
        checkOut: toDbDate(stay.checkOut),
        adults: stay.adults,
        children: stay.children,
        priceBreakdown: quote.nights,
        total: quote.total,
      },
      select: { id: true },
    });
    await occupy(tx, {
      tenantId,
      roomId: stay.roomId,
      startDate: stay.checkIn,
      endDate: stay.checkOut,
      kind: 'STAY',
      stayId: created.id,
    });
  }

  await recordAudit(tx, {
    actorUserId: userId,
    action: 'reservation.created',
    entity: 'reservation',
    entityId: reservation.id,
    metadata: {
      code,
      channel: 'DESK',
      total,
      stays: input.stays.map((s) => ({
        roomId: s.roomId,
        checkIn: s.checkIn,
        checkOut: s.checkOut,
      })),
    },
  });

  return { reservationId: reservation.id, code };
}

/**
 * Cria a reserva de balcão (exige `reservations.write`). Qualquer falha desfaz tudo:
 * `RoomUnavailableError`, `RoomInactiveError`, `MinStayError`, `InvalidStayError`,
 * `NotFoundError` (quarto ou plano fora do hotel, ou plano de outro tipo de quarto).
 * O código é sorteado fora da transação; se colidir com outro do hotel (P2002 em
 * (tenant_id, code)), a transação inteira é refeita com um código novo.
 */
export async function createDeskReservation(
  headers: Headers,
  tenantSlug: string,
  rawInput: DeskReservationInput,
  options: DeskReservationOptions = {},
): Promise<{ reservationId: string; code: string }> {
  const { userId, tenantId } = await requireMembership(headers, tenantSlug, 'reservations.write');
  const input = deskInput.parse(rawInput);
  const nextCode = options.generateCode ?? (() => generateReservationCode());

  for (let attempt = 1; ; attempt++) {
    const code = nextCode();
    try {
      return await withTenant(tenantId, (tx) => book(tx, { tenantId, userId, code, input }));
    } catch (error) {
      if (isUniqueViolationOn(error, RESERVATION_CODE_UNIQUE)) {
        if (attempt >= CODE_ATTEMPTS) throw new ReservationCodeExhaustedError();
        continue;
      }
      throw mapConflict(error);
    }
  }
}

// ---------------------------------------------------------------------------------------
// Mover / estender / cancelar
// ---------------------------------------------------------------------------------------

/** Só reserva ainda não iniciada muda de quarto/datas ou é cancelada. */
const CHANGEABLE: readonly ReservationStatus[] = ['PENDING', 'CONFIRMED'];

const moveInput = z
  .object({
    stayId: z.uuid(),
    roomId: z.uuid(),
    checkIn: localDate,
    checkOut: localDate,
    /** Omitido: mantém o plano se for do tipo do quarto de destino, senão o mais antigo ativo. */
    ratePlanId: z.uuid().optional(),
  })
  .refine(...checkOutAfterCheckIn)
  .refine(...notTooLong);

const cancelInput = z.object({ reservationId: z.uuid(), reason: optionalText(500) });

export type MoveStayInput = z.input<typeof moveInput>;
type ParsedMove = z.output<typeof moveInput>;
export type CancelReservationInput = z.input<typeof cancelInput>;

export interface MovePreview {
  oldTotal: number;
  newTotal: number;
  diff: number;
  available: boolean;
}

/**
 * Trava a linha da reserva (FOR UPDATE) até o fim da transação: mover e cancelar a mesma
 * reserva ao mesmo tempo se enfileiram, e quem chega depois lê o status já gravado.
 */
async function lockReservation(tx: TenantTx, tenantId: string, reservationId: string) {
  const rows = await tx.$queryRaw<{ status: ReservationStatus; total: number; code: string }[]>`
    select status::text as status, total, code from reservation
     where id = ${reservationId}::uuid and tenant_id = ${tenantId}::uuid
       for update`;
  const row = rows[0];
  if (!row) throw new NotFoundError();
  return row;
}

async function resolveMovePlan(
  tx: TenantTx,
  args: { tenantId: string; roomTypeId: string; currentPlanId: string; requested?: string },
): Promise<string> {
  const { tenantId, roomTypeId } = args;
  if (args.requested) {
    const plan = await tx.ratePlan.findFirst({
      where: { id: args.requested, tenantId, roomTypeId },
      select: { active: true },
    });
    if (!plan) throw new NotFoundError();
    if (!plan.active) throw new RatePlanInactiveError(args.requested);
    return args.requested;
  }
  // Mesmo tipo: o plano da reserva continua (mesmo se desativado depois; não é venda nova).
  const current = await tx.ratePlan.findFirst({
    where: { id: args.currentPlanId, tenantId, roomTypeId },
    select: { id: true },
  });
  if (current) return current.id;
  const oldest = await tx.ratePlan.findFirst({
    where: { tenantId, roomTypeId, active: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true },
  });
  if (!oldest) throw new NotFoundError('Este tipo de quarto não tem plano de tarifa ativo.');
  return oldest.id;
}

/** Lê a estadia e o quarto de destino e precifica pelas regras atuais. Não escreve. */
async function planMove(tx: TenantTx, tenantId: string, input: ParsedMove) {
  const stay = await tx.stay.findFirst({
    where: { id: input.stayId, tenantId },
    select: {
      id: true,
      reservationId: true,
      roomId: true,
      ratePlanId: true,
      checkIn: true,
      checkOut: true,
      adults: true,
      children: true,
      total: true,
    },
  });
  if (!stay) throw new NotFoundError();
  const room = await tx.room.findFirst({
    where: { id: input.roomId, tenantId },
    select: { roomTypeId: true, active: true },
  });
  if (!room) throw new NotFoundError();
  const ratePlanId = await resolveMovePlan(tx, {
    tenantId,
    roomTypeId: room.roomTypeId,
    currentPlanId: stay.ratePlanId,
    ...(input.ratePlanId ? { requested: input.ratePlanId } : {}),
  });
  const ctx = await getPricingContext(tx, {
    tenantId,
    roomTypeId: room.roomTypeId,
    ratePlanId,
    checkIn: input.checkIn,
    checkOut: input.checkOut,
  });
  // Acima da capacidade do tipo de destino → InvalidStayError (de quoteStay).
  const quote = quoteStay({
    ...ctx,
    checkIn: input.checkIn,
    checkOut: input.checkOut,
    adults: stay.adults,
    children: stay.children,
  });
  if (quote.minStayViolated) throw new MinStayError(quote.minStay);
  return { stay, roomActive: room.active, ratePlanId, quote };
}

/**
 * Prévia de mover/estender (exige `reservations.write`). Só leitura: nenhuma escrita,
 * nenhum audit, nenhum lock. `available` é falso se o quarto de destino estiver desativado
 * ou tiver ocupação ativa (de OUTRA estadia ou bloqueio) cruzando [checkIn, checkOut).
 */
export async function previewMove(
  headers: Headers,
  tenantSlug: string,
  rawInput: MoveStayInput,
): Promise<MovePreview> {
  const { tenantId } = await requireMembership(headers, tenantSlug, 'reservations.write');
  const input = moveInput.parse(rawInput);
  return withTenant(tenantId, async (tx) => {
    const { stay, roomActive, quote } = await planMove(tx, tenantId, input);
    const clashes = await tx.roomOccupancy.count({
      where: {
        tenantId,
        roomId: input.roomId,
        active: true,
        startDate: { lt: toDbDate(input.checkOut) },
        endDate: { gt: toDbDate(input.checkIn) },
        // A própria ocupação não conta (deslocar sobre as próprias noites é permitido).
        OR: [{ stayId: null }, { stayId: { not: stay.id } }],
      },
    });
    return {
      oldTotal: stay.total,
      newTotal: quote.total,
      diff: quote.total - stay.total,
      available: roomActive && clashes === 0,
    };
  });
}

/**
 * Muda quarto e/ou datas de uma estadia (exige `reservations.write`; reserva `PENDING` ou
 * `CONFIRMED`, senão `InvalidTransitionError`). Reprecifica pelas regras atuais, grava o
 * novo preço da estadia, recalcula o total da reserva (soma de TODAS as estadias) e audita
 * `reservation.moved`. Qualquer recusa (`RoomUnavailableError`, `RoomInactiveError`,
 * `MinStayError`, `InvalidStayError`, `NotFoundError`, `RatePlanInactiveError`) não muda nada.
 */
export async function moveStay(
  headers: Headers,
  tenantSlug: string,
  rawInput: MoveStayInput,
): Promise<void> {
  const { userId, tenantId } = await requireMembership(headers, tenantSlug, 'reservations.write');
  const input = moveInput.parse(rawInput);
  await mapped(() =>
    withTenant(tenantId, async (tx) => {
      const ref = await tx.stay.findFirst({
        where: { id: input.stayId, tenantId },
        select: { reservationId: true },
      });
      if (!ref) throw new NotFoundError();
      const reservation = await lockReservation(tx, tenantId, ref.reservationId);
      if (!CHANGEABLE.includes(reservation.status)) {
        throw new InvalidTransitionError(reservation.status, null);
      }

      const { stay, ratePlanId, quote } = await planMove(tx, tenantId, input);
      // Primeira escrita: trava origem e destino, muda a estadia e a ocupação acompanha.
      await reshape(
        tx,
        { tenantId, stayId: stay.id },
        { roomId: input.roomId, startDate: input.checkIn, endDate: input.checkOut },
      );
      await tx.stay.updateMany({
        where: { id: stay.id, tenantId },
        data: { ratePlanId, priceBreakdown: quote.nights, total: quote.total },
      });
      const sum = await tx.stay.aggregate({
        where: { tenantId, reservationId: stay.reservationId },
        _sum: { total: true },
      });
      const reservationTotal = sum._sum.total ?? 0;
      await tx.reservation.updateMany({
        where: { id: stay.reservationId, tenantId },
        data: { total: reservationTotal },
      });

      await recordAudit(tx, {
        actorUserId: userId,
        action: 'reservation.moved',
        entity: 'reservation',
        entityId: stay.reservationId,
        metadata: {
          stayId: stay.id,
          before: {
            roomId: stay.roomId,
            checkIn: fromDbDate(stay.checkIn),
            checkOut: fromDbDate(stay.checkOut),
            ratePlanId: stay.ratePlanId,
            total: stay.total,
            reservationTotal: reservation.total,
          },
          after: {
            roomId: input.roomId,
            checkIn: input.checkIn,
            checkOut: input.checkOut,
            ratePlanId,
            total: quote.total,
            reservationTotal,
          },
        },
      });
    }),
  );
}

/**
 * Cancela a reserva (exige `reservations.write`; só de `PENDING` ou `CONFIRMED`, senão
 * `InvalidTransitionError`, inclusive se já cancelada). Libera TODAS as ocupações, grava
 * `cancelledAt` e audita `reservation.cancelled` com o motivo. Reembolso: Fase 3.
 */
export async function cancelReservation(
  headers: Headers,
  tenantSlug: string,
  rawInput: CancelReservationInput,
): Promise<void> {
  const { userId, tenantId } = await requireMembership(headers, tenantSlug, 'reservations.write');
  const { reservationId, reason } = cancelInput.parse(rawInput);
  await mapped(() =>
    withTenant(tenantId, async (tx) => {
      // FOR UPDATE: dois cancelamentos simultâneos se enfileiram; o segundo lê CANCELLED.
      const reservation = await lockReservation(tx, tenantId, reservationId);
      if (!CHANGEABLE.includes(reservation.status)) {
        throw new InvalidTransitionError(reservation.status, 'CANCELLED');
      }
      const stays = await tx.stay.findMany({
        where: { tenantId, reservationId },
        select: { id: true },
      });
      for (const s of stays) await release(tx, { tenantId, stayId: s.id });
      await tx.reservation.updateMany({
        where: { id: reservationId, tenantId },
        data: { status: 'CANCELLED', cancelledAt: new Date() },
      });
      await recordAudit(tx, {
        actorUserId: userId,
        action: 'reservation.cancelled',
        entity: 'reservation',
        entityId: reservationId,
        metadata: { code: reservation.code, from: reservation.status, reason: reason ?? null },
      });
    }),
  );
}
