/**
 * Confirmação do sinal pela recepção (Pix conferido no extrato, dinheiro, cartão ou
 * transferência). A reserva `PENDING` vira `CONFIRMED`; a `EXPIRED` (o prazo venceu antes do
 * Pix ser conferido) só volta se as mesmas noites e quartos ainda estiverem livres, tudo ou
 * nada. Qualquer recusa desfaz a transação inteira: nem pagamento, nem status, nem audit.
 *
 * Corrida com o job de expiração: os dois travam a linha da reserva (FOR UPDATE) e leem o
 * status DEPOIS da trava. Se o job ganhou, a confirmação enxerga `EXPIRED` e reocupa; se a
 * confirmação ganhou, o job enxerga `CONFIRMED` e não mexe. Nunca fica CONFIRMED sem ocupação.
 */
import { z } from 'zod';

import { fromDbDate } from '@/lib/dates';
import { recordAudit } from '@/modules/audit/audit';
import { requireMembership } from '@/server/auth/session';
import { withTenant, type TenantTx } from '@/server/db/tenant';

import { RoomUnavailableError, occupy } from './occupancy';
import { DESK_PAYMENT_METHODS, MAX_AMOUNT } from './payments';
import { lockRooms } from './room-lock';
import { InvalidTransitionError, lockReservation, mapped } from './shared';

/** O sinal chegou depois que a reserva expirou e outra reserva já ocupou o quarto. */
export class LateDepositRoomTakenError extends Error {
  readonly code = 'LATE_DEPOSIT_ROOM_TAKEN' as const;
  constructor() {
    super(
      'O quarto já foi ocupado por outra reserva. Devolva o Pix ao hóspede ou faça uma nova reserva.',
    );
    this.name = 'LateDepositRoomTakenError';
  }
}

const confirmInput = z.object({
  reservationId: z.uuid(),
  method: z.enum(DESK_PAYMENT_METHODS),
  /** Centavos; padrão: o `depositAmount` gravado na reserva. */
  amount: z.number().int().positive().max(MAX_AMOUNT).optional(),
});

export type ConfirmDepositInput = z.input<typeof confirmInput>;

/** Reocupa as noites de todas as estadias; um quarto tomado recusa tudo. */
async function reoccupy(tx: TenantTx, tenantId: string, reservationId: string): Promise<void> {
  const stays = await tx.stay.findMany({
    where: { tenantId, reservationId },
    orderBy: { id: 'asc' },
    select: { id: true, roomId: true, checkIn: true, checkOut: true },
  });
  // Todos os quartos de uma vez, ordenados (mesma regra da reserva nova: sem 40P01).
  await lockRooms(
    tx,
    stays.map((s) => s.roomId),
  );
  try {
    for (const stay of stays) {
      await occupy(tx, {
        tenantId,
        roomId: stay.roomId,
        startDate: fromDbDate(stay.checkIn),
        endDate: fromDbDate(stay.checkOut),
        kind: 'STAY',
        stayId: stay.id,
      });
    }
  } catch (error) {
    if (error instanceof RoomUnavailableError) throw new LateDepositRoomTakenError();
    throw error;
  }
}

/**
 * Confirma o recebimento do sinal (exige `reservations.write`): grava o pagamento `DEPOSIT`
 * aprovado com quem confirmou, passa a reserva para `CONFIRMED` sem prazo e audita
 * `reservation.deposit_confirmed`. `EXPIRED` com os quartos livres volta (`reactivated`);
 * com algum tomado → `LateDepositRoomTakenError`. Outro status → `InvalidTransitionError`.
 */
export async function confirmDeposit(
  headers: Headers,
  tenantSlug: string,
  rawInput: ConfirmDepositInput,
): Promise<{ reactivated: boolean }> {
  const { userId, tenantId } = await requireMembership(headers, tenantSlug, 'reservations.write');
  const input = confirmInput.parse(rawInput);
  return mapped(() =>
    withTenant(tenantId, async (tx) => {
      // FOR UPDATE antes de ler o status: a expiração simultânea espera (ou é esperada).
      const locked = await lockReservation(tx, tenantId, input.reservationId);
      if (locked.status !== 'PENDING' && locked.status !== 'EXPIRED') {
        throw new InvalidTransitionError(locked.status, 'CONFIRMED');
      }
      const reactivated = locked.status === 'EXPIRED';
      if (reactivated) await reoccupy(tx, tenantId, input.reservationId);

      const reservation = await tx.reservation.findFirstOrThrow({
        where: { id: input.reservationId, tenantId },
        select: { depositAmount: true },
      });
      const amount = input.amount ?? reservation.depositAmount;
      // Sinal zero (hotel sem sinal, ou total zero): confirma sem lançar pagamento vazio.
      const payment =
        amount > 0
          ? await tx.payment.create({
              data: {
                tenantId,
                reservationId: input.reservationId,
                kind: 'DEPOSIT',
                method: input.method,
                amount,
                status: 'APPROVED',
                confirmedByUserId: userId,
              },
              select: { id: true },
            })
          : null;
      await tx.reservation.updateMany({
        where: { id: input.reservationId, tenantId },
        data: { status: 'CONFIRMED', holdExpiresAt: null },
      });
      await recordAudit(tx, {
        actorUserId: userId,
        action: 'reservation.deposit_confirmed',
        entity: 'reservation',
        entityId: input.reservationId,
        metadata: {
          code: locked.code,
          from: locked.status,
          paymentId: payment?.id ?? null,
          amount,
          method: input.method,
          reactivated,
        },
      });
      return { reactivated };
    }),
  );
}
