/**
 * Reembolso no cancelamento (spec 3A, objetivo 7). O valor sai da política gravada na
 * reserva (`policySnapshot`) e do dia do cancelamento NO FUSO DO HOTEL (`todayIn`), pela
 * regra pura `refundFor`. Quando o hotel cancela, devolve 100% do pago.
 *
 * O Pix do MP gera estornos pendentes com uma origem por linha. O balcão registra
 * devoluções manuais como aprovadas.
 *
 * Quem tem `refunds.approve` (Dono, Gerente) estorna direto ao cancelar; quem só tem
 * `refunds.request` (Recepção) deixa uma solicitação `PENDING`, e o dinheiro só sai na
 * aprovação. Toda decisão trava a linha da reserva primeiro (a mesma trava de cancelar,
 * pagar e confirmar o sinal), então duas aprovações simultâneas se enfileiram e a segunda
 * lê a solicitação já decidida: nunca dois estornos.
 */
import { z } from 'zod';

import { Prisma } from '@/generated/prisma/client';
import type {
  PaymentKind,
  PaymentMethod,
  PaymentStatus,
  RefundRequestStatus,
} from '@/generated/prisma/enums';
import { fromDbDate, todayIn } from '@/lib/dates';
import { formatBRL } from '@/lib/money';
import { recordAudit } from '@/modules/audit/audit';
import { assertCanSettleReservation } from '@/modules/billing/gates';
import { refundFor } from '@/modules/booking/refund-policy';
import type { MpAccessDeps } from '@/modules/payments/mp-access';
import { executeRefunds } from '@/modules/payments/refund-mp';
import { CANCELLATION_TEMPLATES, CancellationPolicy } from '@/modules/rates/policy';
import { NotFoundError } from '@/server/auth/errors';
import { requireMembership } from '@/server/auth/session';
import { withTenant, type TenantTx } from '@/server/db/tenant';

import { paidByReservation, reservationBalance, syncPendingBalance, type Balance } from './balance';
import { ALL_PAYMENT_METHODS, DESK_PAYMENT_METHODS, refundMethodFor } from './payment-methods';
import { InvalidTransitionError, lockReservation, mapped } from './shared';

const DECIDED_LABEL: Record<Exclude<RefundRequestStatus, 'PENDING'>, string> = {
  APPROVED: 'aprovado',
  REJECTED: 'recusado',
};

/** A solicitação já foi aprovada ou recusada (por outra pessoa, ou um clique repetido). */
export class RefundRequestDecidedError extends Error {
  readonly code = 'REFUND_REQUEST_DECIDED' as const;
  constructor(readonly status: Exclude<RefundRequestStatus, 'PENDING'>) {
    super(`Este pedido de reembolso já foi ${DECIDED_LABEL[status]}. Atualize a página.`);
    this.name = 'RefundRequestDecidedError';
  }
}

/** Trava de segurança: o estorno nunca passa do que foi pago (líquido) na reserva. */
export class RefundExceedsPaidError extends Error {
  readonly code = 'REFUND_EXCEEDS_PAID' as const;
  constructor(
    readonly amount: number,
    readonly paid: number,
    message = 'O reembolso passa do valor pago nesta reserva. Confira os pagamentos.',
  ) {
    super(message);
    this.name = 'RefundExceedsPaidError';
  }
}

/**
 * O reembolso calculado agora não é o que a pessoa viu e confirmou (a tela não mostrava o
 * valor, como no mapa, ou ele mudou: virou o dia, entrou um pagamento, trocou "pelo hotel").
 * Nada é gravado; a ficha mostra o valor certo para confirmar de novo.
 */
export class RefundChangedError extends Error {
  readonly code = 'REFUND_CHANGED' as const;
  constructor(
    readonly amount: number,
    message = amount === 0
      ? 'Esta reserva não tem mais reembolso. Confira o valor na ficha e confirme de novo.'
      : `O reembolso desta reserva é de ${formatBRL(amount)}. Confira o valor na ficha e confirme de novo.`,
  ) {
    super(message);
    this.name = 'RefundChangedError';
  }
}

export type RefundOptions = MpAccessDeps;

export interface RefundQuote {
  /** Pago líquido (centavos): aprovados menos estornos; nunca negativo. */
  paid: number;
  refund: { amount: number; pct: number; free: boolean };
}

/** Prévia para quem vai gravar: diz também se a política gravada não pôde ser lida. */
export interface RefundDecision extends RefundQuote {
  policyUnreadable: boolean;
}

export const refundMethod = z.enum(ALL_PAYMENT_METHODS);

/**
 * Quanto devolver se a reserva for cancelada em `now`. A entrada é a da primeira estadia.
 * Snapshot ilegível cai em "Não reembolsável" (o hotel ainda pode cancelar com 100%).
 * Só leitura; quem vai gravar chama isto DEPOIS de travar a reserva.
 */
export async function quoteRefund(
  tx: TenantTx,
  tenantId: string,
  reservationId: string,
  byHotel: boolean,
  now: Date,
): Promise<RefundDecision> {
  const reservation = await tx.reservation.findFirst({
    where: { id: reservationId, tenantId },
    select: {
      policySnapshot: true,
      stays: { orderBy: [{ checkIn: 'asc' }], take: 1, select: { checkIn: true } },
    },
  });
  if (!reservation) throw new NotFoundError();
  const tenant = await tx.tenant.findUniqueOrThrow({
    where: { id: tenantId },
    select: { timezone: true },
  });
  const today = todayIn(tenant.timezone, now);
  const parsed = CancellationPolicy.safeParse(reservation.policySnapshot);
  const policy = parsed.success ? parsed.data : CANCELLATION_TEMPLATES.NON_REFUNDABLE;
  const first = reservation.stays[0];
  const paid = Math.max(
    0,
    (await paidByReservation(tx, tenantId, [reservationId])).get(reservationId) ?? 0,
  );
  const refund = refundFor({
    policy,
    paid,
    checkIn: first ? fromDbDate(first.checkIn) : today,
    cancelledOn: today,
    byHotel,
  });
  const ceiling = await refundableCeiling(tx, tenantId, reservationId);
  return {
    paid,
    refund: { ...refund, amount: Math.min(refund.amount, ceiling) },
    policyUnreadable: !parsed.success,
  };
}

interface MpRefundablePayment {
  paymentId: string;
  providerPaymentId: string;
  providerAccountId: string | null;
  refundable: number;
}

function mpRefundableQuery(tenantId: string, filter: Prisma.Sql) {
  return Prisma.sql`
    select p.id as "paymentId", p.provider_payment_id as "providerPaymentId",
           p.provider_account_id as "providerAccountId",
           (p.amount - coalesce(used.amount, 0))::int as refundable
      from payment p
      left join lateral (
        select sum(r.amount) as amount from payment r
         where r.tenant_id = p.tenant_id and r.refund_of_payment_id = p.id
           and r.kind = 'REFUND' and r.status in ('PENDING', 'APPROVED')
      ) used on true
     where p.tenant_id = ${tenantId}::uuid and p.status = 'APPROVED'
       and p.method = 'PIX_MP' and p.kind <> 'REFUND' and p.provider_payment_id is not null
       and p.amount > coalesce(used.amount, 0) and ${filter}`;
}

export function mpRefundableByPayment(
  tx: TenantTx,
  tenantId: string,
  reservationId: string,
): Promise<MpRefundablePayment[]> {
  return tx.$queryRaw<MpRefundablePayment[]>`
    ${mpRefundableQuery(tenantId, Prisma.sql`p.reservation_id = ${reservationId}::uuid`)}
    order by p.created_at desc, p.id desc`;
}

function refundableOrphansQuery(tenantId: string) {
  const ceiling = refundCeilingQuery(Prisma.sql`
    counted.tenant_id = p.tenant_id and counted.reservation_id = p.reservation_id`);
  return mpRefundableQuery(tenantId, Prisma.sql`p.orphan and (${ceiling}) > 0`);
}

export async function countRefundableOrphans(
  headers: Headers,
  tenantSlug: string,
): Promise<number> {
  const { tenantId } = await requireMembership(headers, tenantSlug, 'refunds.approve', {
    allowWhenSuspended: true,
  });
  return withTenant(tenantId, async (tx) => {
    const [row] = await tx.$queryRaw<{ count: number }[]>`
      select count(*)::int from (${refundableOrphansQuery(tenantId)}) pix`;
    return row?.count ?? 0;
  });
}

export async function listRefundableOrphans(headers: Headers, tenantSlug: string) {
  const { tenantId } = await requireMembership(headers, tenantSlug, 'refunds.approve', {
    allowWhenSuspended: true,
  });
  return withTenant(tenantId, async (tx) => {
    const timezone = await tx.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { timezone: true },
    });
    const items = await tx.$queryRaw<
      {
        paymentId: string;
        code: string;
        amount: number;
        date: Date;
      }[]
    >`
      select p.id as "paymentId", r.code, p.amount,
             coalesce(p.approved_at, p.created_at) as date
      from (${refundableOrphansQuery(tenantId)}) pix
      join payment p on p.id = pix."paymentId" and p.tenant_id = ${tenantId}::uuid
      join reservation r on r.id = p.reservation_id and r.tenant_id = p.tenant_id
      order by date desc, p.id desc`;
    return { items, timezone: timezone.timezone };
  });
}

function refundCeilingQuery(filter: Prisma.Sql) {
  return Prisma.sql`
    select greatest(0, coalesce(sum(case when counted.kind = 'REFUND'
      then -counted.amount else counted.amount end), 0)) as amount
      from payment counted
     where ${filter} and (counted.status = 'APPROVED'
       or (counted.kind = 'REFUND' and counted.status = 'PENDING'))`;
}

export async function refundableCeiling(
  tx: TenantTx,
  tenantId: string,
  reservationId: string,
): Promise<number> {
  const [row] = await tx.$queryRaw<{ amount: bigint }[]>(
    refundCeilingQuery(Prisma.sql`
    counted.tenant_id = ${tenantId}::uuid and counted.reservation_id = ${reservationId}::uuid`),
  );
  return Number(row?.amount ?? 0);
}

/** Grava a intenção de estorno. O chamador trava a reserva e executa o MP após o commit. */
export async function recordRefund(
  tx: TenantTx,
  args: {
    tenantId: string;
    reservationId: string;
    userId: string;
    amount: number;
    method?: PaymentMethod;
    sourcePaymentId?: string;
    retryOfRefundId?: string;
    /** Data de aprovação do estorno manual (o do MP ganha a sua quando o MP confirma). */
    now: Date;
  },
): Promise<{ paymentId: string; method: PaymentMethod; refundPaymentIds: string[] }> {
  const { tenantId, reservationId, amount, sourcePaymentId, retryOfRefundId, now } = args;
  const ceiling = await refundableCeiling(tx, tenantId, reservationId);
  if (amount <= 0 || amount > ceiling) throw new RefundExceedsPaidError(amount, ceiling);

  const sources =
    args.method === undefined || args.method === 'PIX_MP' || sourcePaymentId
      ? await mpRefundableByPayment(tx, tenantId, reservationId)
      : [];
  const eligible = sourcePaymentId
    ? sources.filter((p) => p.paymentId === sourcePaymentId)
    : sources;
  const mpRefundable = eligible.reduce((total, source) => total + source.refundable, 0);
  const method =
    args.method ??
    refundMethodFor(
      await tx.payment.findMany({
        where: { tenantId, reservationId, status: 'APPROVED', kind: { not: 'REFUND' } },
        select: { kind: true, method: true, status: true, amount: true, createdAt: true },
      }),
      amount,
      mpRefundable,
    );

  if ((method === 'PIX_MP' || sourcePaymentId) && amount > mpRefundable)
    throw new RefundExceedsPaidError(
      amount,
      mpRefundable,
      'O valor disponível para estorno pelo Mercado Pago mudou. Confira os pagamentos.',
    );

  const data = {
    tenantId,
    reservationId,
    kind: 'REFUND' as const,
    method,
    confirmedByUserId: args.userId,
    retryOfRefundId,
  };
  if (method !== 'PIX_MP') {
    const { id } = await tx.payment.create({
      data: {
        ...data,
        amount,
        status: 'APPROVED',
        approvedAt: now,
        refundOfPaymentId: sourcePaymentId,
      },
      select: { id: true },
    });
    await syncPendingBalance(tx, tenantId, reservationId);
    return { paymentId: id, method, refundPaymentIds: [] };
  }

  const refundPaymentIds: string[] = [];
  let remaining = amount;
  for (const source of eligible) {
    const part = Math.min(source.refundable, remaining);
    const { id } = await tx.payment.create({
      data: {
        ...data,
        amount: part,
        status: 'PENDING',
        refundOfPaymentId: source.paymentId,
        providerAccountId: source.providerAccountId,
      },
      select: { id: true },
    });
    refundPaymentIds.push(id);
    remaining -= part;
    if (remaining === 0) break;
  }
  return { paymentId: refundPaymentIds[0]!, method, refundPaymentIds };
}

const previewInput = z.object({ reservationId: z.uuid(), byHotel: z.boolean().default(false) });

/**
 * Prévia do cancelamento (exige `reservations.write`): o pago e o reembolso pela política,
 * no dia de hoje no fuso do hotel. Só leitura: nenhum lock, nenhuma escrita.
 */
export async function previewCancellation(
  headers: Headers,
  tenantSlug: string,
  rawInput: z.input<typeof previewInput>,
  options: RefundOptions = {},
): Promise<RefundQuote> {
  // Leitura: o painel suspenso fica só para consulta (D4).
  const { tenantId } = await requireMembership(headers, tenantSlug, 'reservations.write', {
    allowWhenSuspended: true,
  });
  const { reservationId, byHotel } = previewInput.parse(rawInput);
  const now = (options.now ?? (() => new Date()))();
  return withTenant(tenantId, async (tx) => {
    const { paid, refund } = await quoteRefund(tx, tenantId, reservationId, byHotel, now);
    return { paid, refund };
  });
}

/**
 * Trava a reserva da solicitação e depois a própria solicitação, e confere que ainda está
 * `PENDING`. Solicitação de outro hotel ou inexistente → `NotFoundError`.
 */
async function lockPendingRequest(tx: TenantTx, tenantId: string, requestId: string) {
  const ref = await tx.refundRequest.findFirst({
    where: { id: requestId, tenantId },
    select: { reservationId: true },
  });
  if (!ref) throw new NotFoundError();
  const reservation = await lockReservation(tx, tenantId, ref.reservationId);
  const rows = await tx.$queryRaw<{ status: RefundRequestStatus; amount: number }[]>`
    select status::text as status, amount from refund_request
     where id = ${requestId}::uuid and tenant_id = ${tenantId}::uuid
       for update`;
  const request = rows[0];
  if (!request) throw new NotFoundError();
  if (request.status !== 'PENDING') throw new RefundRequestDecidedError(request.status);
  return { reservationId: ref.reservationId, code: reservation.code, amount: request.amount };
}

const approveInput = z.object({ requestId: z.uuid(), method: refundMethod.optional() });
export type ApproveRefundInput = z.input<typeof approveInput>;

/**
 * Aprova a solicitação (exige `refunds.approve`): grava o estorno (forma escolhida, ou a do
 * maior pagamento aprovado), passa a solicitação para `APPROVED` e audita `refund.approved`.
 * Já decidida → `RefundRequestDecidedError`, sem escrever nada.
 */
export async function approveRefund(
  headers: Headers,
  tenantSlug: string,
  rawInput: z.input<typeof approveInput>,
  options: RefundOptions = {},
): Promise<{ paymentId: string; amount: number; method: PaymentMethod }> {
  const { userId, tenantId } = await requireMembership(headers, tenantSlug, 'refunds.approve');
  const input = approveInput.parse(rawInput);
  const now = (options.now ?? (() => new Date()))();
  const { refundPaymentIds, ...result } = await mapped(() =>
    withTenant(tenantId, async (tx) => {
      const request = await lockPendingRequest(tx, tenantId, input.requestId);
      const { paymentId, method, refundPaymentIds } = await recordRefund(tx, {
        tenantId,
        reservationId: request.reservationId,
        userId,
        amount: request.amount,
        ...(input.method ? { method: input.method } : {}),
        now,
      });
      await tx.refundRequest.updateMany({
        where: { id: input.requestId, tenantId },
        data: { status: 'APPROVED', decidedByUserId: userId, decidedAt: now },
      });
      await recordAudit(tx, {
        actorUserId: userId,
        action: 'refund.approved',
        entity: 'refund_request',
        entityId: input.requestId,
        metadata: {
          requestId: input.requestId,
          reservationId: request.reservationId,
          code: request.code,
          amount: request.amount,
          method,
          paymentId,
        },
      });
      return { paymentId, amount: request.amount, method, refundPaymentIds };
    }),
  );
  await executeRefunds(tenantId, refundPaymentIds, options);
  return result;
}

const rejectInput = z.object({
  requestId: z.uuid(),
  reason: z.string().trim().min(1).max(500),
});
export type RejectRefundInput = z.input<typeof rejectInput>;

/**
 * Recusa a solicitação (exige `refunds.approve`): nenhum pagamento, a solicitação vira
 * `REJECTED` e o motivo fica no audit `refund.rejected`.
 */
export async function rejectRefund(
  headers: Headers,
  tenantSlug: string,
  rawInput: z.input<typeof rejectInput>,
  options: RefundOptions = {},
): Promise<void> {
  const { userId, tenantId } = await requireMembership(headers, tenantSlug, 'refunds.approve');
  const input = rejectInput.parse(rawInput);
  const now = (options.now ?? (() => new Date()))();
  await mapped(() =>
    withTenant(tenantId, async (tx) => {
      const request = await lockPendingRequest(tx, tenantId, input.requestId);
      await tx.refundRequest.updateMany({
        where: { id: input.requestId, tenantId },
        data: {
          status: 'REJECTED',
          decidedByUserId: userId,
          decidedAt: now,
          decisionReason: input.reason,
        },
      });
      await recordAudit(tx, {
        actorUserId: userId,
        action: 'refund.rejected',
        entity: 'refund_request',
        entityId: input.requestId,
        metadata: {
          requestId: input.requestId,
          reservationId: request.reservationId,
          code: request.code,
          amount: request.amount,
          reason: input.reason,
        },
      });
    }),
  );
}

const retryInput = z.object({ refundPaymentId: z.uuid() });
const manualInput = retryInput.extend({ method: z.enum(DESK_PAYMENT_METHODS) });
const orphanInput = z.object({
  paymentId: z.uuid(),
  expectedAmount: z.number().int().nonnegative(),
});

export type RetryRefundInput = z.input<typeof retryInput>;
export type ManualRefundInput = z.input<typeof manualInput>;
export type OrphanRefundInput = z.input<typeof orphanInput>;

async function replaceFailedRefund(
  tx: TenantTx,
  tenantId: string,
  userId: string,
  refundId: string,
  method: PaymentMethod,
  now: Date,
) {
  const ref = await tx.payment.findFirst({
    where: {
      tenantId,
      id: refundId,
      kind: 'REFUND',
      status: 'REJECTED',
      ...(method === 'PIX_MP' ? { method: 'PIX_MP' } : {}),
    },
    select: { reservationId: true, amount: true, refundOfPaymentId: true },
  });
  if (!ref || (method === 'PIX_MP' && !ref.refundOfPaymentId)) throw new NotFoundError();
  await lockReservation(tx, tenantId, ref.reservationId);
  const replacement = await tx.payment.findFirst({
    where: { tenantId, retryOfRefundId: refundId },
    select: { id: true },
  });
  if (replacement) throw new NotFoundError('Este estorno já foi tratado. Atualize a ficha.');
  const result = await recordRefund(tx, {
    tenantId,
    reservationId: ref.reservationId,
    userId,
    amount: ref.amount,
    method,
    sourcePaymentId: ref.refundOfPaymentId ?? undefined,
    retryOfRefundId: refundId,
    now,
  });
  await recordAudit(tx, {
    actorUserId: userId,
    action: method === 'PIX_MP' ? 'refund.retried' : 'refund.manual_registered',
    entity: 'payment',
    entityId: result.paymentId,
    metadata: { reservationId: ref.reservationId, refundId, amount: ref.amount, method },
  });
  return result;
}

export async function retryRefund(
  headers: Headers,
  tenantSlug: string,
  rawInput: RetryRefundInput,
  options: RefundOptions = {},
): Promise<void> {
  const { tenantId, userId } = await requireMembership(headers, tenantSlug, 'refunds.approve');
  const { refundPaymentId } = retryInput.parse(rawInput);
  const now = (options.now ?? (() => new Date()))();
  const { refundPaymentIds } = await mapped(() =>
    withTenant(tenantId, (tx) =>
      replaceFailedRefund(tx, tenantId, userId, refundPaymentId, 'PIX_MP', now),
    ),
  );
  await executeRefunds(tenantId, refundPaymentIds, options);
}

export async function registerManualRefund(
  headers: Headers,
  tenantSlug: string,
  rawInput: ManualRefundInput,
  options: RefundOptions = {},
): Promise<void> {
  const { tenantId, userId } = await requireMembership(headers, tenantSlug, 'refunds.approve');
  const { refundPaymentId, method } = manualInput.parse(rawInput);
  const now = (options.now ?? (() => new Date()))();
  await mapped(() =>
    withTenant(tenantId, (tx) =>
      replaceFailedRefund(tx, tenantId, userId, refundPaymentId, method, now),
    ),
  );
}

export async function refundOrphan(
  headers: Headers,
  tenantSlug: string,
  rawInput: OrphanRefundInput,
  options: RefundOptions = {},
): Promise<void> {
  const { tenantId, userId } = await requireMembership(headers, tenantSlug, 'refunds.approve');
  const { paymentId, expectedAmount } = orphanInput.parse(rawInput);
  const now = (options.now ?? (() => new Date()))();
  const { refundPaymentIds } = await mapped(() =>
    withTenant(tenantId, async (tx) => {
      const payment = await tx.payment.findFirst({
        where: {
          tenantId,
          id: paymentId,
          kind: { not: 'REFUND' },
          status: 'APPROVED',
          orphan: true,
          method: 'PIX_MP',
        },
        select: { reservationId: true },
      });
      if (!payment) throw new NotFoundError();
      await lockReservation(tx, tenantId, payment.reservationId);
      const sources = await mpRefundableByPayment(tx, tenantId, payment.reservationId);
      const sourceAmount =
        sources.find((source) => source.paymentId === paymentId)?.refundable ?? 0;
      const ceiling = await refundableCeiling(tx, tenantId, payment.reservationId);
      const amount = Math.min(sourceAmount, ceiling);
      if (amount === 0 || amount !== expectedAmount) throw new RefundChangedError(amount);
      const failed = await tx.payment.findFirst({
        where: {
          tenantId,
          reservationId: payment.reservationId,
          kind: 'REFUND',
          method: 'PIX_MP',
          status: 'REJECTED',
          refundOfPaymentId: paymentId,
          replacement: null,
        },
        select: { id: true },
      });
      if (failed) {
        throw new RefundChangedError(
          amount,
          'Este Pix já tem um estorno recusado. Confira as opções na ficha.',
        );
      }
      return recordRefund(tx, {
        tenantId,
        reservationId: payment.reservationId,
        userId,
        amount,
        method: 'PIX_MP',
        sourcePaymentId: paymentId,
        now,
      });
    }),
  );
  await executeRefunds(tenantId, refundPaymentIds, options);
}

export interface PendingRefund {
  requestId: string;
  reservationId: string;
  code: string;
  guestName: string;
  amount: number;
  reason: string;
  /** "Cancelado pelo hotel" (100%). */
  byHotel: boolean;
  /** Percentual usado; `null` em pedidos anteriores a esta coluna. */
  pct: number | null;
  createdAt: Date;
}

export interface PendingRefunds {
  /** No máximo `PENDING_LIST_MAX`, o mais antigo primeiro. */
  items: PendingRefund[];
  /** Total de pendentes do hotel (pode passar do que a lista traz). */
  total: number;
}

/** Teto da lista de pendentes (a tela mostra o total à parte). */
export const PENDING_LIST_MAX = 50;

/**
 * Solicitações `PENDING` do hotel, a mais antiga primeiro, e o total (exige
 * `refunds.approve`).
 */
export async function listPendingRefunds(
  headers: Headers,
  tenantSlug: string,
): Promise<PendingRefunds> {
  // Leitura: o painel suspenso fica só para consulta (D4).
  const { tenantId } = await requireMembership(headers, tenantSlug, 'refunds.approve', {
    allowWhenSuspended: true,
  });
  return withTenant(tenantId, async (tx) => {
    const where = { tenantId, status: 'PENDING' as const };
    const rows = await tx.refundRequest.findMany({
      where,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: PENDING_LIST_MAX,
      select: {
        id: true,
        reservationId: true,
        amount: true,
        reason: true,
        byHotel: true,
        pct: true,
        createdAt: true,
        reservation: { select: { code: true, guest: { select: { name: true } } } },
      },
    });
    const total =
      rows.length < PENDING_LIST_MAX ? rows.length : await tx.refundRequest.count({ where });
    return {
      total,
      items: rows.map((r) => ({
        requestId: r.id,
        reservationId: r.reservationId,
        code: r.reservation.code,
        guestName: r.reservation.guest.name,
        amount: r.amount,
        reason: r.reason,
        byHotel: r.byHotel,
        pct: r.pct,
        createdAt: r.createdAt,
      })),
    };
  });
}

/**
 * Crédito que pode voltar ao hóspede: o pago além de diárias + consumos, menos os estornos
 * ainda pendentes (o MP em processamento já saiu, só não foi confirmado). Nunca negativo.
 */
export function creditRefundCeiling(balance: Balance, pendingRefunds: number): number {
  return Math.max(0, balance.paid - (balance.total + balance.extras) - pendingRefunds);
}

/** Σ dos estornos (`REFUND`) ainda `PENDING`, os que o `paid` do saldo não enxerga. */
export function pendingRefundsOf(
  payments: ReadonlyArray<{ kind: PaymentKind; status: PaymentStatus; amount: number }>,
): number {
  return payments.reduce(
    (sum, p) => (p.kind === 'REFUND' && p.status === 'PENDING' ? sum + p.amount : sum),
    0,
  );
}

const creditInput = z.object({
  reservationId: z.uuid(),
  amount: z.number().int().positive(),
  method: refundMethod.optional(),
  sourcePaymentId: z.uuid().optional(),
});
export type RefundCreditInput = z.input<typeof creditInput>;

/**
 * Devolve ao hóspede o que ele pagou a mais (exige `refunds.approve`). Só reserva em
 * hospedagem ou encerrada; o valor não passa do crédito (`creditRefundCeiling`). A gravação
 * e o Mercado Pago são os de `recordRefund`; audita `reservation.credit_refunded`.
 */
export async function refundCredit(
  headers: Headers,
  tenantSlug: string,
  rawInput: RefundCreditInput,
  options: RefundOptions = {},
): Promise<{ paymentId: string }> {
  // Passa no suspenso para devolver crédito durante a estadia ou após a saída.
  const { userId, tenantId } = await requireMembership(headers, tenantSlug, 'refunds.approve', {
    allowWhenSuspended: true,
  });
  const input = creditInput.parse(rawInput);
  const now = (options.now ?? (() => new Date()))();
  const { paymentId, refundPaymentIds } = await mapped(() =>
    withTenant(tenantId, async (tx) => {
      const reservation = await lockReservation(tx, tenantId, input.reservationId);
      await assertCanSettleReservation(tx, tenantId, reservation.status, { allowCheckedOut: true });
      if (reservation.status !== 'CHECKED_IN' && reservation.status !== 'CHECKED_OUT') {
        throw new InvalidTransitionError(
          reservation.status,
          null,
          'Só dá para devolver crédito de reserva em hospedagem ou encerrada.',
        );
      }
      const balance = await reservationBalance(tx, tenantId, input.reservationId);
      const pending = await tx.payment.aggregate({
        where: {
          tenantId,
          reservationId: input.reservationId,
          kind: 'REFUND',
          status: 'PENDING',
        },
        _sum: { amount: true },
      });
      const ceiling = creditRefundCeiling(balance, pending._sum.amount ?? 0);
      if (input.amount > ceiling) {
        throw new RefundExceedsPaidError(
          input.amount,
          ceiling,
          ceiling === 0
            ? 'Esta reserva não tem crédito a devolver.'
            : `O crédito do hóspede é de ${formatBRL(ceiling)}. Confira o valor.`,
        );
      }
      const result = await recordRefund(tx, {
        tenantId,
        reservationId: input.reservationId,
        userId,
        amount: input.amount,
        ...(input.method ? { method: input.method } : {}),
        ...(input.sourcePaymentId ? { sourcePaymentId: input.sourcePaymentId } : {}),
        now,
      });
      await recordAudit(tx, {
        actorUserId: userId,
        action: 'reservation.credit_refunded',
        entity: 'reservation',
        entityId: input.reservationId,
        metadata: {
          reservationId: input.reservationId,
          code: reservation.code,
          amount: input.amount,
          method: result.method,
          paymentId: result.paymentId,
        },
      });
      return result;
    }),
  );
  await executeRefunds(tenantId, refundPaymentIds, options);
  return { paymentId };
}
