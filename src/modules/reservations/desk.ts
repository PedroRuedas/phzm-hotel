/**
 * Reserva de balcão (canal DESK): um hóspede, de 1 a 10 estadias, tudo ou nada numa única
 * `withTenant`. Nasce `CONFIRMED` (sinal com prazo é da Fase 3). Preço e política ficam
 * gravados como snapshot: mudar a tarifa depois não altera reservas existentes.
 */
import { z } from 'zod';

import { diffDays, parseLocalDate, toDbDate, type LocalDate } from '@/lib/dates';
import { recordAudit } from '@/modules/audit/audit';
import { quoteStay, type Quote } from '@/modules/rates/quote';
import { CancellationPolicy, getPricingContext } from '@/modules/rates/rates';
import { NotFoundError } from '@/server/auth/errors';
import { requireMembership } from '@/server/auth/session';
import { withTenant, type TenantTx } from '@/server/db/tenant';

import { generateReservationCode } from './code';
import { RoomInactiveError, occupy } from './occupancy';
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

const stayInput = z
  .object({
    roomId: z.uuid(),
    ratePlanId: z.uuid(),
    checkIn: localDate,
    checkOut: localDate,
    adults: z.number().int().min(1).max(20),
    children: z.number().int().min(0).max(20).default(0),
  })
  .refine((s) => s.checkOut > s.checkIn, {
    message: 'A data de saída deve ser posterior à de entrada.',
    path: ['checkOut'],
  })
  .refine((s) => withinMaxNights(s.checkIn, s.checkOut), {
    message: `Uma estadia pode ter no máximo ${MAX_NIGHTS} noites.`,
    path: ['checkOut'],
  });

const deskInput = z.object({
  guest: z.object({
    name: z.string().trim().min(1).max(120),
    phone: z
      .string()
      .trim()
      .regex(/^\+[1-9]\d{7,14}$/, { message: 'Telefone no formato internacional (+5511…).' })
      .optional(),
    email: z.email().max(254).optional(),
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

  const priced: Priced[] = [];
  for (const stay of input.stays) {
    const room = byId.get(stay.roomId);
    if (!room) throw new NotFoundError();
    if (!room.active) throw new RoomInactiveError(room.id);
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
      if (isDeadlock(error)) throw new ReservationConflictError();
      throw error;
    }
  }
}
