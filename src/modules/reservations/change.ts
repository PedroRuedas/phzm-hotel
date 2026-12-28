/**
 * Mover/estender uma estadia reprecifica pelas regras ATUAIS (é uma nova venda daquelas
 * noites); a política de cancelamento continua a acordada na reserva. Cancelar libera os
 * quartos, calcula o reembolso por essa política e audita (ver `refunds.ts`).
 */
import { z } from 'zod';

import { fromDbDate, toDbDate } from '@/lib/dates';
import { recordAudit } from '@/modules/audit/audit';
import { cancelQueuedMessages } from '@/modules/messages/enqueue';
import { closeOpenPix } from '@/modules/payments/open-pix';
import { executeRefunds } from '@/modules/payments/refund-mp';
import { quoteStay } from '@/modules/rates/quote';
import { getPricingContext } from '@/modules/rates/rates';
import { depositFor } from '@/modules/settings/deposit';
import { getSettings } from '@/modules/settings/settings';
import { ForbiddenError, NotFoundError } from '@/server/auth/errors';
import { can } from '@/server/auth/permissions';
import { requireMembership } from '@/server/auth/session';
import { withTenant, type TenantTx } from '@/server/db/tenant';

import { release, reshape } from './occupancy';
import { lockRooms } from './room-lock';
import {
  RefundChangedError,
  quoteRefund,
  recordRefund,
  refundMethod as refundMethodSchema,
  type RefundOptions,
} from './refunds';
import {
  CHANGEABLE,
  InvalidTransitionError,
  MinStayError,
  RatePlanInactiveError,
  checkOutAfterCheckIn,
  localDate,
  lockReservation,
  mapped,
  notTooLong,
  optionalText,
} from './shared';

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

const cancelInput = z.object({
  reservationId: z.uuid(),
  reason: optionalText(500),
  /** "Cancelado pelo hotel": devolve 100% do pago, qualquer que seja a política. */
  byHotel: z.boolean().default(false),
  /** Forma do estorno; omitida, a do maior pagamento aprovado. */
  refundMethod: refundMethodSchema.optional(),
  /**
   * O reembolso (centavos) que a pessoa viu na tela e confirmou. Obrigatório quando há
   * reembolso: diferente do calculado (ou ausente) → `RefundChangedError`, nada gravado.
   */
  expectedRefund: z.number().int().min(0).optional(),
});

export type MoveStayInput = z.input<typeof moveInput>;
type ParsedMove = z.output<typeof moveInput>;
export type CancelReservationInput = z.input<typeof cancelInput>;

export interface CancelResult {
  /** Reembolso pela política (centavos); 0 sem nada pago ou sem direito. */
  refundAmount: number;
  /** `recorded`: estorno gravado; `requested`: solicitação aguardando aprovação. */
  refund: 'none' | 'recorded' | 'submitted' | 'requested';
}

export interface MovePreview {
  oldTotal: number;
  newTotal: number;
  diff: number;
  available: boolean;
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

async function findStay(tx: TenantTx, tenantId: string, stayId: string) {
  const stay = await tx.stay.findFirst({
    where: { id: stayId, tenantId },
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
  return stay;
}

type CurrentStay = Awaited<ReturnType<typeof findStay>>;

/**
 * Mesmo quarto, mesmas datas e mesmo plano (omitido conta como o atual): não há o que mudar.
 * Não reprecifica pelas regras atuais nem audita; o preço acordado continua.
 */
function isNoOp(stay: CurrentStay, input: ParsedMove): boolean {
  return (
    input.roomId === stay.roomId &&
    input.checkIn === fromDbDate(stay.checkIn) &&
    input.checkOut === fromDbDate(stay.checkOut) &&
    (input.ratePlanId === undefined || input.ratePlanId === stay.ratePlanId)
  );
}

/** Lê o quarto de destino e precifica a estadia pelas regras atuais. Não escreve. */
async function planMove(tx: TenantTx, tenantId: string, stay: CurrentStay, input: ParsedMove) {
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
  return { roomActive: room.active, ratePlanId, quote };
}

/**
 * Prévia de mover/estender (exige `reservations.write`). Só leitura: nenhuma escrita,
 * nenhum audit, nenhum lock. `available` é falso se a reserva não aceita mudança (status
 * fora de `CHANGEABLE`), se o quarto de destino estiver desativado ou tiver ocupação ativa
 * (de OUTRA estadia ou bloqueio) cruzando [checkIn, checkOut). Sem mudança (mesmo quarto,
 * datas e plano), `newTotal` é o total atual: `moveStay` não reprecificaria.
 */
export async function previewMove(
  headers: Headers,
  tenantSlug: string,
  rawInput: MoveStayInput,
): Promise<MovePreview> {
  // Leitura: o painel suspenso fica só para consulta (D4).
  const { tenantId } = await requireMembership(headers, tenantSlug, 'reservations.write', {
    allowWhenSuspended: true,
  });
  const input = moveInput.parse(rawInput);
  return withTenant(tenantId, async (tx) => {
    const stay = await findStay(tx, tenantId, input.stayId);
    const reservation = await tx.reservation.findFirst({
      where: { id: stay.reservationId, tenantId },
      select: { status: true },
    });
    if (!reservation) throw new NotFoundError();
    const changeable = CHANGEABLE.includes(reservation.status);
    if (isNoOp(stay, input)) {
      return { oldTotal: stay.total, newTotal: stay.total, diff: 0, available: changeable };
    }
    const { roomActive, quote } = await planMove(tx, tenantId, stay, input);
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
      available: changeable && roomActive && clashes === 0,
    };
  });
}

/**
 * Muda quarto e/ou datas de uma estadia (exige `reservations.write`; reserva `PENDING` ou
 * `CONFIRMED`, senão `InvalidTransitionError`). Reprecifica pelas regras atuais, grava o
 * novo preço da estadia, recalcula o total da reserva (soma de TODAS as estadias) e audita
 * `reservation.moved`. Qualquer recusa (`RoomUnavailableError`, `RoomInactiveError`,
 * `MinStayError`, `InvalidStayError`, `NotFoundError`, `RatePlanInactiveError`) não muda nada.
 * Mesmo quarto, datas e plano: não faz nada (nem reprecifica, nem audita).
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

      // Relida com a reserva travada: quem moveu antes já gravou.
      const stay = await findStay(tx, tenantId, input.stayId);
      if (isNoOp(stay, input)) return;
      // A troca de tipo no inventário usa o mesmo lock. A tarifa deve refletir
      // o tipo visto após adquirir os locks de origem e destino.
      await lockRooms(tx, [stay.roomId, input.roomId]);
      const { ratePlanId, quote } = await planMove(tx, tenantId, stay, input);
      // Primeira escrita: muda a estadia e a ocupação acompanha.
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
      // O CHECK `deposit_amount <= total` recusaria um total menor que o sinal. Na PENDING o
      // sinal ainda não foi pago: recalcula pela política do hotel. Depois de confirmada, o
      // sinal combinado fica, limitado ao novo total.
      const current = await tx.reservation.findFirstOrThrow({
        where: { id: stay.reservationId, tenantId },
        select: { depositAmount: true },
      });
      let depositAmount = Math.min(current.depositAmount, reservationTotal);
      if (reservation.status === 'PENDING') {
        const settings = await getSettings(tx, tenantId);
        depositAmount = depositFor(reservationTotal, {
          type: settings.depositType,
          value: settings.depositValue,
        });
      }
      await tx.reservation.updateMany({
        where: { id: stay.reservationId, tenantId },
        data: { total: reservationTotal, depositAmount },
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
 * `InvalidTransitionError`, inclusive se já cancelada). Trava a reserva ANTES de ler status
 * e pagamentos (cancelar, pagar e confirmar o sinal se enfileiram), libera TODAS as
 * ocupações por `release`, grava `cancelledAt` e calcula o reembolso pela política gravada
 * no dia de hoje no fuso do hotel (`byHotel`: 100%).
 *
 * Reembolso maior que zero: quem tem `refunds.approve` grava o estorno na hora (forma
 * `refundMethod`, ou a do maior pagamento aprovado); quem só tem `refunds.request` deixa
 * uma solicitação `PENDING` (audit `refund.requested`) e o dinheiro só sai na aprovação.
 * Audita `reservation.cancelled` com `refundAmount` e `byHotel` (e `policyUnreadable` quando
 * a política gravada não pôde ser lida e valeu "Não reembolsável").
 *
 * Reembolso maior que zero só sai confirmado: `expectedRefund` ausente ou diferente do valor
 * calculado agora → `RefundChangedError`, antes de qualquer escrita (vale para os dois papéis).
 * Reserva com pago líquido acima de zero também exige `expectedRefund`, mesmo com reembolso 0:
 * o mapa (que não manda o valor) encaminha para a ficha.
 *
 * Depois do commit, encerra o Pix do MP ainda aberto da reserva (`closeOpenPix`).
 */
export async function cancelReservation(
  headers: Headers,
  tenantSlug: string,
  rawInput: CancelReservationInput,
  options: RefundOptions = {},
): Promise<CancelResult> {
  const { userId, tenantId, role } = await requireMembership(
    headers,
    tenantSlug,
    'reservations.write',
  );
  const { reservationId, reason, byHotel, refundMethod, expectedRefund } =
    cancelInput.parse(rawInput);
  const now = (options.now ?? (() => new Date()))();
  const { refundPaymentIds, ...result } = await mapped(() =>
    withTenant(tenantId, async (tx) => {
      // FOR UPDATE: dois cancelamentos simultâneos se enfileiram; o segundo lê CANCELLED.
      const reservation = await lockReservation(tx, tenantId, reservationId);
      if (!CHANGEABLE.includes(reservation.status)) {
        throw new InvalidTransitionError(reservation.status, 'CANCELLED');
      }
      const { paid, refund, policyUnreadable } = await quoteRefund(
        tx,
        tenantId,
        reservationId,
        byHotel,
        now,
      );
      // Antes da primeira escrita: o valor que vai sair é exatamente o que foi confirmado.
      // Sem confirmação (mapa) só passa quando nada foi pago: com dinheiro na reserva, mesmo
      // com reembolso 0 (o hotel fica com tudo), a decisão é na ficha, que mostra o valor e
      // oferece "Cancelado pelo hotel". Com confirmação, tem de bater, inclusive quando o
      // reembolso caiu para 0 depois que a ficha mostrou um valor.
      const confirmedMismatch = expectedRefund !== undefined && expectedRefund !== refund.amount;
      const unconfirmed = expectedRefund === undefined && (refund.amount > 0 || paid > 0);
      if (confirmedMismatch || unconfirmed) {
        throw new RefundChangedError(refund.amount);
      }
      const stays = await tx.stay.findMany({
        where: { tenantId, reservationId },
        select: { id: true },
      });
      for (const s of stays) await release(tx, { tenantId, stayId: s.id });
      await tx.reservation.updateMany({
        where: { id: reservationId, tenantId },
        data: { status: 'CANCELLED', cancelledAt: now },
      });
      // Os avisos ainda na fila (confirmação, link de pagamento...) não saem mais.
      await cancelQueuedMessages(tx, tenantId, reservationId);

      let outcome: CancelResult['refund'] = 'none';
      let paymentId: string | null = null;
      let refundPaymentIds: string[] = [];
      let refundRequestId: string | null = null;
      if (refund.amount > 0) {
        if (can(role, 'refunds.approve')) {
          const recorded = await recordRefund(tx, {
            tenantId,
            reservationId,
            userId,
            amount: refund.amount,
            ...(refundMethod ? { method: refundMethod } : {}),
            now,
          });
          paymentId = recorded.paymentId;
          refundPaymentIds = recorded.refundPaymentIds;
          outcome = recorded.method === 'PIX_MP' ? 'submitted' : 'recorded';
        } else if (can(role, 'refunds.request')) {
          refundRequestId = (
            await tx.refundRequest.create({
              data: {
                tenantId,
                reservationId,
                amount: refund.amount,
                reason: reason ?? (byHotel ? 'Cancelado pelo hotel' : 'Cancelamento da reserva'),
                byHotel,
                pct: refund.pct,
                requestedByUserId: userId,
              },
              select: { id: true },
            })
          ).id;
          outcome = 'requested';
        } else {
          throw new ForbiddenError();
        }
      }

      await recordAudit(tx, {
        actorUserId: userId,
        action: 'reservation.cancelled',
        entity: 'reservation',
        entityId: reservationId,
        metadata: {
          code: reservation.code,
          from: reservation.status,
          reason: reason ?? null,
          byHotel,
          refundAmount: refund.amount,
          refundPct: refund.pct,
          refund: outcome,
          paymentId,
          refundRequestId,
          ...(policyUnreadable ? { policyUnreadable: true } : {}),
        },
      });
      if (refundRequestId) {
        await recordAudit(tx, {
          actorUserId: userId,
          action: 'refund.requested',
          entity: 'refund_request',
          entityId: refundRequestId,
          metadata: {
            requestId: refundRequestId,
            reservationId,
            code: reservation.code,
            amount: refund.amount,
            byHotel,
            pct: refund.pct,
          },
        });
      }
      return { refundAmount: refund.amount, refund: outcome, refundPaymentIds };
    }),
  );
  // Depois do commit: o Pix do MP ainda aberto não pode mais ser pago (melhor esforço).
  await closeOpenPix(tenantId, reservationId, 'reservation_cancelled', userId, options);
  await executeRefunds(tenantId, refundPaymentIds, options);
  return result;
}
