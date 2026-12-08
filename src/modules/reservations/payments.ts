/**
 * Pagamentos manuais do balcão (dinheiro, cartão na maquininha, Pix conferido à mão,
 * transferência) e o saldo da reserva. O Pix do Mercado Pago (`PIX_MP`) e os estornos
 * (`REFUND`) não nascem aqui: chegam pelo fluxo do provedor e pela política (Fase 3).
 *
 * Saldo = total − Σ pagamentos `APPROVED` (estorno entra negativo). Pagar acima do saldo é
 * aceito (o hóspede pode deixar crédito); a resposta traz `overpaid` para a interface avisar.
 */
import { z } from 'zod';

import type { ReservationStatus } from '@/generated/prisma/enums';
import { recordAudit } from '@/modules/audit/audit';
import { NotFoundError } from '@/server/auth/errors';
import { requireMembership } from '@/server/auth/session';
import { withTenant, type TenantTx } from '@/server/db/tenant';

import { DESK_PAYMENT_METHODS } from './payment-methods';
import { InvalidTransitionError, lockReservation, mapped } from './shared';

/** Teto do `int4` da coluna `amount`: acima disso o banco recusaria com erro cru. */
export const MAX_AMOUNT = 2_147_483_647;

export { DESK_PAYMENT_METHODS } from './payment-methods';

/**
 * Recebe pagamento: antes, durante e depois da estadia, e a multa de não comparecimento.
 * `PENDING` fica de fora: ali o dinheiro só entra por "Confirmar recebimento do sinal"
 * (`confirmDeposit`), que também confirma a reserva. Um pagamento solto numa `PENDING`
 * ficaria preso quando o prazo vencesse e a reserva expirasse.
 */
export const PAYABLE: readonly ReservationStatus[] = [
  'CONFIRMED',
  'CHECKED_IN',
  'CHECKED_OUT',
  'NO_SHOW',
];

const deskPaymentInput = z.object({
  reservationId: z.uuid(),
  method: z.enum(DESK_PAYMENT_METHODS),
  kind: z.enum(['DEPOSIT', 'BALANCE', 'EXTRA']),
  /** Centavos. */
  amount: z.number().int().positive().max(MAX_AMOUNT),
});

export type DeskPaymentInput = z.input<typeof deskPaymentInput>;

export interface ReservationBalance {
  total: number;
  paid: number;
  balance: number;
}

/**
 * Total, pago e saldo da reserva (centavos). Só conta pagamentos `APPROVED`; `REFUND`
 * subtrai. Reserva de outro hotel ou inexistente → `NotFoundError`.
 */
export async function reservationBalance(
  tx: TenantTx,
  tenantId: string,
  reservationId: string,
): Promise<ReservationBalance> {
  const reservation = await tx.reservation.findFirst({
    where: { id: reservationId, tenantId },
    select: { total: true },
  });
  if (!reservation) throw new NotFoundError();
  const paid = (await paidByReservation(tx, tenantId, [reservationId])).get(reservationId) ?? 0;
  return { total: reservation.total, paid, balance: reservation.total - paid };
}

/**
 * Σ pagamentos `APPROVED` de várias reservas, numa única consulta (sem N+1): soma no banco,
 * um grupo por reserva e tipo; `REFUND` subtrai. Reserva sem pagamento não aparece no mapa
 * (quem chama usa `?? 0`). Única fonte da regra de "pago", usada por `reservationBalance`.
 */
export async function paidByReservation(
  tx: TenantTx,
  tenantId: string,
  reservationIds: readonly string[],
): Promise<Map<string, number>> {
  const paid = new Map<string, number>();
  if (reservationIds.length === 0) return paid;
  const sums = await tx.payment.groupBy({
    by: ['reservationId', 'kind'],
    where: { tenantId, reservationId: { in: [...reservationIds] }, status: 'APPROVED' },
    _sum: { amount: true },
  });
  for (const g of sums) {
    const signed = (g.kind === 'REFUND' ? -1 : 1) * (g._sum.amount ?? 0);
    paid.set(g.reservationId, (paid.get(g.reservationId) ?? 0) + signed);
  }
  return paid;
}

/** Saldo (centavos) de várias reservas de uma vez: `total − pago`. Mesma regra de `reservationBalance`. */
export async function reservationBalances(
  tx: TenantTx,
  tenantId: string,
  reservations: ReadonlyArray<{ id: string; total: number }>,
): Promise<Map<string, number>> {
  const paid = await paidByReservation(
    tx,
    tenantId,
    reservations.map((r) => r.id),
  );
  return new Map(reservations.map((r) => [r.id, r.total - (paid.get(r.id) ?? 0)]));
}

/**
 * Lança um pagamento manual do balcão (exige `reservations.write`), já `APPROVED` e com
 * `confirmedByUserId` = quem lançou, e audita `payment.recorded` na mesma transação.
 * Reserva `PENDING` (o sinal entra por `confirmDeposit`), `CANCELLED` ou `EXPIRED` →
 * `InvalidTransitionError`; de outro hotel → `NotFoundError`.
 */
export async function recordDeskPayment(
  headers: Headers,
  tenantSlug: string,
  rawInput: DeskPaymentInput,
): Promise<{ paymentId: string; overpaid: boolean }> {
  const { userId, tenantId } = await requireMembership(headers, tenantSlug, 'reservations.write');
  const input = deskPaymentInput.parse(rawInput);
  return mapped(() =>
    withTenant(tenantId, async (tx) => {
      // FOR UPDATE: pagamento e cancelamento simultâneos se enfileiram; quem vem depois vê
      // o status já gravado (não entra pagamento numa reserva que acabou de ser cancelada).
      const reservation = await lockReservation(tx, tenantId, input.reservationId);
      if (reservation.status === 'PENDING') {
        throw new InvalidTransitionError(
          'PENDING',
          null,
          'Esta reserva aguarda o sinal. Use "Confirmar recebimento do sinal" para registrar o pagamento e confirmar a reserva.',
        );
      }
      if (!PAYABLE.includes(reservation.status)) {
        throw new InvalidTransitionError(reservation.status, null);
      }
      const payment = await tx.payment.create({
        data: {
          tenantId,
          reservationId: input.reservationId,
          kind: input.kind,
          method: input.method,
          amount: input.amount,
          status: 'APPROVED',
          confirmedByUserId: userId,
        },
        select: { id: true },
      });
      const { total, paid, balance } = await reservationBalance(tx, tenantId, input.reservationId);
      const overpaid = paid > total;
      await recordAudit(tx, {
        actorUserId: userId,
        action: 'payment.recorded',
        entity: 'payment',
        entityId: payment.id,
        metadata: {
          reservationId: input.reservationId,
          code: reservation.code,
          amount: input.amount,
          method: input.method,
          kind: input.kind,
          balance,
          overpaid,
        },
      });
      return { paymentId: payment.id, overpaid };
    }),
  );
}
