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

import { fromDbDate, todayIn } from '@/lib/dates';
import { recordAudit } from '@/modules/audit/audit';
import { requireMembership } from '@/server/auth/session';
import { withTenant, type TenantTx } from '@/server/db/tenant';
import type { PaymentMethod } from '@/generated/prisma/enums';
import { enqueueReservationConfirmed } from '@/modules/messages/enqueue';
import { closeOpenPix } from '@/modules/payments/open-pix';

import { syncPendingBalance } from './balance';
import { RoomInactiveError, RoomUnavailableError, occupy } from './occupancy';
import { DESK_PAYMENT_METHODS, MAX_AMOUNT } from './payments';
import { lockRooms } from './room-lock';
import { InvalidTransitionError, lockReservation, mapped } from './shared';

const LATE_ADVICE = 'Devolva o Pix ao hóspede ou faça uma nova reserva.';

/**
 * O sinal chegou depois que a reserva expirou e o quarto não pode mais ser dela: outra
 * reserva já o ocupou (`taken`) ou ele foi desativado (`inactive`). A orientação é a mesma.
 */
export class LateDepositRoomTakenError extends Error {
  readonly code = 'LATE_DEPOSIT_ROOM_TAKEN' as const;
  constructor(readonly reason: 'taken' | 'inactive' = 'taken') {
    super(
      reason === 'inactive'
        ? `O quarto foi desativado. ${LATE_ADVICE}`
        : `O quarto já foi ocupado por outra reserva. ${LATE_ADVICE}`,
    );
    this.name = 'LateDepositRoomTakenError';
  }
}

/** O sinal chegou depois que a reserva expirou e a data de entrada (no fuso do hotel) já passou. */
export class LateDepositPastCheckInError extends Error {
  readonly code = 'LATE_DEPOSIT_PAST_CHECK_IN' as const;
  constructor() {
    super(`A data de entrada já passou. ${LATE_ADVICE}`);
    this.name = 'LateDepositPastCheckInError';
  }
}

/**
 * O sinal chegou depois que a reserva expirou e os dados do hóspede já foram anonimizados
 * (LGPD): a reserva não volta a valer, com a mesma orientação do sinal tardio.
 */
export class LateDepositGuestAnonymizedError extends Error {
  readonly code = 'LATE_DEPOSIT_GUEST_ANONYMIZED' as const;
  constructor() {
    super(`Os dados deste hóspede foram anonimizados. ${LATE_ADVICE}`);
    this.name = 'LateDepositGuestAnonymizedError';
  }
}

export interface ConfirmDepositOptions {
  /** Relógio injetável ("hoje" no fuso do hotel, para o sinal tardio). */
  now?: () => Date;
}

const confirmInput = z.object({
  reservationId: z.uuid(),
  method: z.enum(DESK_PAYMENT_METHODS),
  /** Centavos; padrão: o `depositAmount` gravado na reserva. */
  amount: z.number().int().positive().max(MAX_AMOUNT).optional(),
});

export type ConfirmDepositInput = z.input<typeof confirmInput>;

/**
 * Reocupa as noites de todas as estadias; um quarto tomado ou desativado recusa tudo, e
 * uma entrada já passada (no fuso do hotel) também. Estadia cuja ocupação já está ativa
 * (linha avulsa) fica como está: reocupá-la daria um P2002 cru.
 */
async function reoccupy(
  tx: TenantTx,
  tenantId: string,
  reservationId: string,
  now: Date,
): Promise<void> {
  const stays = await tx.stay.findMany({
    where: { tenantId, reservationId },
    orderBy: { id: 'asc' },
    select: {
      id: true,
      roomId: true,
      checkIn: true,
      checkOut: true,
      occupancies: { where: { tenantId, active: true }, select: { id: true } },
    },
  });
  const tenant = await tx.tenant.findUniqueOrThrow({
    where: { id: tenantId },
    select: { timezone: true },
  });
  const today = todayIn(tenant.timezone, now);
  if (stays.some((s) => fromDbDate(s.checkIn) < today)) throw new LateDepositPastCheckInError();

  // Todos os quartos de uma vez, ordenados (mesma regra da reserva nova: sem 40P01).
  await lockRooms(
    tx,
    stays.map((s) => s.roomId),
  );
  try {
    for (const stay of stays) {
      if (stay.occupancies.length > 0) continue;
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
    if (error instanceof RoomUnavailableError) throw new LateDepositRoomTakenError('taken');
    if (error instanceof RoomInactiveError) throw new LateDepositRoomTakenError('inactive');
    throw error;
  }
}

/** O pagamento que confirma o sinal: um novo (balcão) ou um já gravado (Pix do MP aprovado). */
export type DepositPayment =
  | { kind: 'new'; method: PaymentMethod; amount: number; confirmedByUserId: string | null }
  | { kind: 'existing'; id: string; method: PaymentMethod; amount: number };

/**
 * Aplica um sinal recebido a uma reserva já travada (`lockReservation`) em `PENDING` ou
 * `EXPIRED`: reocupa os quartos da `EXPIRED` (pode lançar `LateDepositRoomTakenError`,
 * `LateDepositPastCheckInError` ou, com o hóspede anonimizado, `LateDepositGuestAnonymizedError`), lança o pagamento novo ou reaproveita o existente (o Pix do
 * MP não ganha um segundo DEPOSIT), passa a reserva para `CONFIRMED` sem prazo, audita
 * `reservation.deposit_confirmed` e enfileira o aviso `reserva_confirmada` (idempotente por
 * reserva; Fase 5B §5.5.5). Quem chama decide o que fazer com uma recusa.
 */
export async function applyDepositApproved(
  tx: TenantTx,
  tenantId: string,
  reservation: { id: string; code: string; status: 'PENDING' | 'EXPIRED' },
  payment: DepositPayment,
  actorUserId: string | null,
  deps: { now?: () => Date } = {},
): Promise<{ reactivated: boolean; paymentId: string | null }> {
  const now = (deps.now ?? (() => new Date()))();
  const reactivated = reservation.status === 'EXPIRED';
  if (reactivated) {
    // Hóspede anonimizado (LGPD) não volta a ter reserva: o Pix tardio é devolvido.
    const { guest } = await tx.reservation.findUniqueOrThrow({
      where: { tenantId_id: { tenantId, id: reservation.id } },
      select: { guest: { select: { anonymizedAt: true } } },
    });
    if (guest.anonymizedAt) throw new LateDepositGuestAnonymizedError();
    await reoccupy(tx, tenantId, reservation.id, now);
  }
  let paymentId: string | null;
  if (payment.kind === 'existing') {
    paymentId = payment.id;
  } else {
    // Sinal zero (hotel sem sinal, ou total zero): confirma sem lançar pagamento vazio.
    paymentId =
      payment.amount > 0
        ? (
            await tx.payment.create({
              data: {
                tenantId,
                reservationId: reservation.id,
                kind: 'DEPOSIT',
                method: payment.method,
                amount: payment.amount,
                status: 'APPROVED',
                approvedAt: now,
                confirmedByUserId: payment.confirmedByUserId,
              },
              select: { id: true },
            })
          ).id
        : null;
  }
  await tx.reservation.updateMany({
    where: { id: reservation.id, tenantId },
    data: { status: 'CONFIRMED', holdExpiresAt: null },
  });
  await recordAudit(tx, {
    actorUserId,
    action: 'reservation.deposit_confirmed',
    entity: 'reservation',
    entityId: reservation.id,
    metadata: {
      code: reservation.code,
      from: reservation.status,
      paymentId,
      amount: payment.amount,
      method: payment.method,
      reactivated,
    },
  });
  await enqueueReservationConfirmed(tx, tenantId, reservation.id, now);
  return { reactivated, paymentId };
}

/**
 * Confirma o recebimento do sinal (exige `reservations.write`): grava o pagamento `DEPOSIT`
 * aprovado com quem confirmou, passa a reserva para `CONFIRMED` sem prazo e audita
 * `reservation.deposit_confirmed`. `EXPIRED` com os quartos livres volta (`reactivated`);
 * com algum tomado ou desativado → `LateDepositRoomTakenError`; com a entrada já passada no
 * fuso do hotel → `LateDepositPastCheckInError`. Outro status → `InvalidTransitionError`.
 *
 * Depois do commit, encerra o Pix do MP ainda aberto da reserva (cancela no MP, melhor
 * esforço, e marca `EXPIRED`): o hóspede não paga duas vezes.
 */
export async function confirmDeposit(
  headers: Headers,
  tenantSlug: string,
  rawInput: ConfirmDepositInput,
  options: ConfirmDepositOptions = {},
): Promise<{ reactivated: boolean }> {
  const { userId, tenantId } = await requireMembership(headers, tenantSlug, 'reservations.write');
  const input = confirmInput.parse(rawInput);
  const result = await mapped(() =>
    withTenant(tenantId, async (tx) => {
      // FOR UPDATE antes de ler o status: a expiração simultânea espera (ou é esperada).
      const locked = await lockReservation(tx, tenantId, input.reservationId);
      if (locked.status !== 'PENDING' && locked.status !== 'EXPIRED') {
        throw new InvalidTransitionError(locked.status, 'CONFIRMED');
      }
      const reservation = await tx.reservation.findFirstOrThrow({
        where: { id: input.reservationId, tenantId },
        select: { depositAmount: true },
      });
      const { reactivated } = await applyDepositApproved(
        tx,
        tenantId,
        { id: input.reservationId, code: locked.code, status: locked.status },
        {
          kind: 'new',
          method: input.method,
          amount: input.amount ?? reservation.depositAmount,
          confirmedByUserId: userId,
        },
        userId,
        { now: options.now },
      );
      await syncPendingBalance(tx, tenantId, input.reservationId);
      return { reactivated };
    }),
  );
  await closeOpenPix(tenantId, input.reservationId, 'deposit_confirmed', userId);
  return result;
}
