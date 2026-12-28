/**
 * Reserva de balcão (canal DESK): um hóspede, de 1 a 10 estadias, tudo ou nada numa única
 * `withTenant`. O núcleo tudo ou nada (`createReservationCore`) e a repetição por código
 * colidido (`withReservationCode`) também servem a reserva do site (`booking/public-booking.ts`). Nasce `CONFIRMED`, ou `PENDING` com `awaitDeposit` (o quarto fica segurado
 * por `deskHoldHours` até a recepção confirmar o sinal, em `deposit.ts`). O sinal da
 * política do hotel fica gravado em `depositAmount` nos dois casos. Preço e política ficam
 * gravados como snapshot: mudar a tarifa depois não altera reservas existentes.
 *
 * Mover/estender e cancelar ficam em `change.ts`; erros e validadores comuns, em `shared.ts`.
 */
import { z } from 'zod';

import { toDbDate } from '@/lib/dates';
import { recordAudit } from '@/modules/audit/audit';
import { assertCanCreateReservations } from '@/modules/billing/gates';
import type { LocalDate } from '@/lib/dates';
import { quoteStay, type Quote } from '@/modules/rates/quote';
import { CancellationPolicy, getPricingContext } from '@/modules/rates/rates';
import { depositFor } from '@/modules/settings/deposit';
import { phoneLookupOf, recordWhatsappOptIn } from '@/modules/messages/consent';
import { enqueueReservationConfirmed } from '@/modules/messages/enqueue';
import { getSettings } from '@/modules/settings/settings';
import { NotFoundError } from '@/server/auth/errors';
import { requireMembership } from '@/server/auth/session';
import { withTenant, type TenantTx } from '@/server/db/tenant';

import { generateReservationCode } from './code';
import { MAX_STAYS } from './limits';
import { RoomInactiveError, occupy } from './occupancy';
import { isUniqueViolationOn } from './pg-errors';
import { lockRooms } from './room-lock';
import {
  MinStayError,
  RatePlanInactiveError,
  blankAsMissing,
  checkOutAfterCheckIn,
  localDate,
  mapConflict,
  notTooLong,
  optionalText,
} from './shared';

/** 1 tentativa + 3 novas se o código sorteado já existir no hotel. */
const CODE_ATTEMPTS = 4;
/** Índice único (tenant_id, code), migration `20261203090000_reservations`. */
const RESERVATION_CODE_UNIQUE = {
  index: 'reservation_tenant_id_code_key',
  fields: ['tenant_id', 'code'],
} as const;

/** Todas as tentativas sortearam códigos já usados (improvável: 31^6 combinações). */
export class ReservationCodeExhaustedError extends Error {
  readonly code = 'RESERVATION_CODE_EXHAUSTED' as const;
  constructor() {
    super('Não foi possível gerar o código da reserva. Tente de novo.');
    this.name = 'ReservationCodeExhaustedError';
  }
}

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
  /** Nasce `PENDING`, segurando o quarto até a recepção confirmar o sinal. */
  awaitDeposit: z.boolean().default(false),
  /** "O hóspede autorizou avisos pelo WhatsApp" (spec 5B §5.5.2). */
  whatsappOptIn: z.boolean().default(false),
});

export type DeskReservationInput = z.input<typeof deskInput>;
type ParsedInput = z.output<typeof deskInput>;

/** Uma estadia já validada: quarto escolhido, plano e datas. */
export interface CoreStay {
  roomId: string;
  ratePlanId: string;
  checkIn: LocalDate;
  checkOut: LocalDate;
  adults: number;
  children: number;
}

/** Entrada já validada do núcleo: o hóspede e as estadias, nunca preço vindo de fora. */
export interface CoreInput {
  guest: {
    name: string;
    phone?: string | undefined;
    email?: string | undefined;
    notes?: string | undefined;
  };
  stays: CoreStay[];
  notes?: string | undefined;
}

export interface CoreOptions {
  channel: 'DESK' | 'DIRECT';
  status: 'PENDING' | 'CONFIRMED';
  holdExpiresAt: Date | null;
  /** Sinal a partir do total recalculado (`depositFor` com a política do hotel). */
  depositAmount: (total: number) => number;
  code: string;
  publicToken?: string;
  /** Consentimento aceito (versão e instante): gravado na reserva e no hóspede. */
  consent?: { version: string; at: Date };
  /** Autorização de avisos pelo WhatsApp (origem e instante), gravada logo depois do hóspede. */
  whatsappOptIn?: { source: 'CHECKOUT' | 'DESK'; at: Date };
  /** Quem criou; `null` para a reserva feita pelo hóspede no site. */
  actorUserId: string | null;
  /** Campos extras do audit `reservation.created`. */
  auditMetadata?: Record<string, unknown>;
  /** Relógio da transação (fila de avisos da reserva que nasce `CONFIRMED`). */
  now: Date;
}

export interface DeskReservationOptions {
  /** Injetável para teste (colisão de código determinística). */
  generateCode?: () => string;
  /** Relógio injetável (prazo do sinal). */
  now?: () => Date;
}

const HOUR_MS = 3_600_000;

interface Priced {
  stay: CoreStay;
  quote: Quote;
}

/** Trava, confere e precifica tudo antes da primeira escrita. */
async function priceStays(tx: TenantTx, tenantId: string, input: CoreInput): Promise<Priced[]> {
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

/**
 * Núcleo tudo ou nada de uma reserva nova, dentro da transação do chamador: trava os
 * quartos, precifica pelo `quoteStay`, grava hóspede, reserva, estadias e ocupações e audita
 * `reservation.created`. Qualquer recusa (`SubscriptionRestrictedError`, `RoomUnavailableError`,
 * `RoomInactiveError`, `MinStayError`, `InvalidStayError`, `NotFoundError`) desfaz a transação
 * inteira. A reserva que nasce `CONFIRMED` enfileira o aviso `reserva_confirmada` na mesma
 * transação, depois da autorização do WhatsApp (Fase 5B §5.5.5).
 */
export async function createReservationCore(
  tx: TenantTx,
  tenantId: string,
  input: CoreInput,
  options: CoreOptions,
): Promise<{ reservationId: string; code: string }> {
  const { code } = options;
  // Em RESTRICTED e SUSPENDED não nasce reserva nova (balcão e vitrine). O Pix tardio
  // (`reoccupy`) e o `moveStay` não passam por aqui (D11).
  await assertCanCreateReservations(tx, tenantId);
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
      consentVersion: options.consent?.version ?? null,
      consentAt: options.consent?.at ?? null,
      phoneLookup: phoneLookupOf(input.guest.phone),
    },
    select: { id: true },
  });
  // A autorização entra antes de tudo o que enfileira mensagem (Fase 5B, Task 13b).
  if (options.whatsappOptIn) {
    const { source, at } = options.whatsappOptIn;
    await recordWhatsappOptIn(tx, tenantId, guest.id, source, at);
    await recordAudit(tx, {
      actorUserId: options.actorUserId,
      action: 'guest.whatsapp_opt_in',
      entity: 'guest',
      entityId: guest.id,
      metadata: { source },
    });
  }

  const total = priced.reduce((sum, p) => sum + p.quote.total, 0);
  const depositAmount = options.depositAmount(total);
  const reservation = await tx.reservation.create({
    data: {
      tenantId,
      code,
      guestId: guest.id,
      channel: options.channel,
      status: options.status,
      holdExpiresAt: options.holdExpiresAt,
      total,
      depositAmount,
      publicToken: options.publicToken ?? null,
      consentVersion: options.consent?.version ?? null,
      consentAt: options.consent?.at ?? null,
      policySnapshot,
      notes: input.notes ?? null,
      createdByUserId: options.actorUserId,
    },
    select: { id: true },
  });
  // O principal também é hóspede da reserva (`reservationGuests`, Fase 5B §5.2.1).
  await tx.reservationGuest.create({
    data: {
      tenantId,
      reservationId: reservation.id,
      guestId: guest.id,
      isPrimary: true,
      position: 0,
    },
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
    actorUserId: options.actorUserId,
    action: 'reservation.created',
    entity: 'reservation',
    entityId: reservation.id,
    metadata: {
      code,
      channel: options.channel,
      total,
      depositAmount,
      ...options.auditMetadata,
      stays: input.stays.map((s) => ({
        roomId: s.roomId,
        checkIn: s.checkIn,
        checkOut: s.checkOut,
      })),
    },
  });

  // Depois da autorização e do `phoneLookup` gravados acima: senão a linha do WhatsApp não nasce.
  if (options.status === 'CONFIRMED') {
    await enqueueReservationConfirmed(tx, tenantId, reservation.id, options.now);
  }

  return { reservationId: reservation.id, code };
}

/**
 * Roda `run` numa `withTenant` com um código sorteado fora da transação; se colidir com
 * outro do hotel (P2002 em (tenant_id, code)), refaz a transação inteira com um código novo.
 * Deadlock e timeout viram `ReservationConflictError`.
 */
export async function withReservationCode<T>(
  tenantId: string,
  nextCode: () => string,
  run: (tx: TenantTx, code: string) => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const code = nextCode();
    try {
      return await withTenant(tenantId, (tx) => run(tx, code));
    } catch (error) {
      if (isUniqueViolationOn(error, RESERVATION_CODE_UNIQUE)) {
        if (attempt >= CODE_ATTEMPTS) throw new ReservationCodeExhaustedError();
        continue;
      }
      throw mapConflict(error);
    }
  }
}

/** Escrita transacional usada pelo balcão e pelo seed do piloto. */
export function bookDeskReservation(
  tx: TenantTx,
  args: { tenantId: string; userId: string; code: string; input: DeskReservationInput; now: Date },
): Promise<{ reservationId: string; code: string }> {
  return book(tx, { ...args, input: deskInput.parse(args.input) });
}

async function book(
  tx: TenantTx,
  args: { tenantId: string; userId: string; code: string; input: ParsedInput; now: Date },
): Promise<{ reservationId: string; code: string }> {
  const { tenantId, userId, code, input, now } = args;
  const settings = await getSettings(tx, tenantId);
  return createReservationCore(tx, tenantId, input, {
    channel: 'DESK',
    status: input.awaitDeposit ? 'PENDING' : 'CONFIRMED',
    holdExpiresAt: input.awaitDeposit
      ? new Date(now.getTime() + settings.deskHoldHours * HOUR_MS)
      : null,
    depositAmount: (total) =>
      depositFor(total, { type: settings.depositType, value: settings.depositValue }),
    code,
    actorUserId: userId,
    ...(input.whatsappOptIn ? { whatsappOptIn: { source: 'DESK' as const, at: now } } : {}),
    auditMetadata: { awaitDeposit: input.awaitDeposit },
    now,
  });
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
  const now = options.now ?? (() => new Date());

  return withReservationCode(tenantId, nextCode, (tx, code) =>
    book(tx, { tenantId, userId, code, input, now: now() }),
  );
}
