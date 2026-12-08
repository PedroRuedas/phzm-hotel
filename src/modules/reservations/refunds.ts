/**
 * Reembolso no cancelamento (spec 3A, objetivo 7). O valor sai da política gravada na
 * reserva (`policySnapshot`) e do dia do cancelamento NO FUSO DO HOTEL (`todayIn`), pela
 * regra pura `refundFor`. Quando o hotel cancela, devolve 100% do pago.
 *
 * Na 3A o estorno é só registrado: um pagamento `REFUND` `APPROVED` com valor positivo (o
 * saldo já o subtrai) e a forma usada. A devolução do dinheiro é manual.
 *
 * Quem tem `refunds.approve` (Dono, Gerente) estorna direto ao cancelar; quem só tem
 * `refunds.request` (Recepção) deixa uma solicitação `PENDING`, e o dinheiro só sai na
 * aprovação. Toda decisão trava a linha da reserva primeiro (a mesma trava de cancelar,
 * pagar e confirmar o sinal), então duas aprovações simultâneas se enfileiram e a segunda
 * lê a solicitação já decidida: nunca dois estornos.
 */
import { z } from 'zod';

import type { PaymentMethod, RefundRequestStatus } from '@/generated/prisma/enums';
import { fromDbDate, todayIn } from '@/lib/dates';
import { formatBRL } from '@/lib/money';
import { recordAudit } from '@/modules/audit/audit';
import { refundFor } from '@/modules/booking/refund-policy';
import { CANCELLATION_TEMPLATES, CancellationPolicy } from '@/modules/rates/policy';
import { NotFoundError } from '@/server/auth/errors';
import { requireMembership } from '@/server/auth/session';
import { withTenant, type TenantTx } from '@/server/db/tenant';

import { ALL_PAYMENT_METHODS, refundMethodFor } from './payment-methods';
import { paidByReservation } from './payments';
import { lockReservation, mapped } from './shared';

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
  ) {
    super('O reembolso passa do valor pago nesta reserva. Confira os pagamentos.');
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
  constructor(readonly amount: number) {
    super(
      amount === 0
        ? 'Esta reserva não tem mais reembolso. Confira o valor na ficha e confirme de novo.'
        : `O reembolso desta reserva é de ${formatBRL(amount)}. Confira o valor na ficha e confirme de novo.`,
    );
    this.name = 'RefundChangedError';
  }
}

export interface RefundOptions {
  /** Relógio injetável: o dia do cancelamento (no fuso do hotel) e o instante da decisão. */
  now?: () => Date;
}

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
  return { paid, refund, policyUnreadable: !parsed.success };
}

/** Forma padrão do estorno desta reserva (a do maior pagamento aprovado). */
async function defaultMethod(
  tx: TenantTx,
  tenantId: string,
  reservationId: string,
): Promise<PaymentMethod> {
  const payments = await tx.payment.findMany({
    where: { tenantId, reservationId, status: 'APPROVED' },
    select: { kind: true, method: true, status: true, amount: true, createdAt: true },
  });
  return refundMethodFor(payments) ?? 'PIX_MANUAL';
}

/**
 * Grava o estorno (`REFUND` `APPROVED`, valor positivo). A reserva já deve estar travada.
 * Recusa (`RefundExceedsPaidError`) se passar do pago líquido. Devolve o id e a forma.
 */
export async function recordRefund(
  tx: TenantTx,
  args: {
    tenantId: string;
    reservationId: string;
    userId: string;
    amount: number;
    method?: PaymentMethod;
  },
): Promise<{ paymentId: string; method: PaymentMethod }> {
  const { tenantId, reservationId, amount } = args;
  const paid = (await paidByReservation(tx, tenantId, [reservationId])).get(reservationId) ?? 0;
  if (amount <= 0 || amount > paid) throw new RefundExceedsPaidError(amount, paid);
  const method = args.method ?? (await defaultMethod(tx, tenantId, reservationId));
  const payment = await tx.payment.create({
    data: {
      tenantId,
      reservationId,
      kind: 'REFUND',
      method,
      amount,
      status: 'APPROVED',
      confirmedByUserId: args.userId,
    },
    select: { id: true },
  });
  return { paymentId: payment.id, method };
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
  const { tenantId } = await requireMembership(headers, tenantSlug, 'reservations.write');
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
): Promise<{ paymentId: string; amount: number }> {
  const { userId, tenantId } = await requireMembership(headers, tenantSlug, 'refunds.approve');
  const input = approveInput.parse(rawInput);
  const now = (options.now ?? (() => new Date()))();
  return mapped(() =>
    withTenant(tenantId, async (tx) => {
      const request = await lockPendingRequest(tx, tenantId, input.requestId);
      const { paymentId, method } = await recordRefund(tx, {
        tenantId,
        reservationId: request.reservationId,
        userId,
        amount: request.amount,
        ...(input.method ? { method: input.method } : {}),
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
      return { paymentId, amount: request.amount };
    }),
  );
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
  const { tenantId } = await requireMembership(headers, tenantSlug, 'refunds.approve');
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
