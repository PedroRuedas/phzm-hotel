/**
 * Pagamentos manuais do balcão (dinheiro, cartão na maquininha, Pix conferido à mão,
 * transferência) e o saldo da reserva. O Pix do Mercado Pago (`PIX_MP`) e os estornos
 * (`REFUND`) não nascem aqui: chegam pelo fluxo do provedor e pela política (Fase 3).
 *
 * O saldo sai da regra única (`balance.ts`: total + consumos − pago). Pagar acima do saldo é
 * aceito (o hóspede pode deixar crédito); a resposta traz `overpaid` para a interface avisar.
 * O pagamento que zera o saldo de uma saída com pendência limpa a pendência.
 */
import { z } from 'zod';

import type { ReservationStatus } from '@/generated/prisma/enums';
import { recordAudit } from '@/modules/audit/audit';
import { requireMembership } from '@/server/auth/session';
import { withTenant } from '@/server/db/tenant';

import { reservationBalance } from './balance';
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
      const { balance } = await reservationBalance(tx, tenantId, input.reservationId);
      // Pago acima de total + consumos: saldo negativo, o hóspede ficou com crédito.
      const overpaid = balance < 0;
      // Saída com pendência: o pagamento que zera o saldo a encerra, na mesma transação.
      const pendingCleared =
        balance <= 0 &&
        (
          await tx.reservation.updateMany({
            where: { id: input.reservationId, tenantId, pendingBalance: { not: null } },
            data: { pendingBalance: null, pendingReason: null },
          })
        ).count > 0;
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
          ...(pendingCleared ? { pendingCleared } : {}),
        },
      });
      return { paymentId: payment.id, overpaid };
    }),
  );
}
