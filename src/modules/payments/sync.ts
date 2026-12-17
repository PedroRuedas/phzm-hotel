/**
 * Sincronização de um Pix do Mercado Pago: aplica a verdade do MP ao pagamento local e à
 * reserva. Idempotente; chamada pelo webhook, pela consulta da tela do token, pela varredura
 * do worker e pela nova tentativa manual, inclusive ao mesmo tempo.
 *
 * Regras de confiança:
 * - o status vem só do `GET /v1/payments/{id}` com o token do hotel (nunca do corpo do
 *   webhook nem do cliente), feito FORA da transação;
 * - o `external_reference` tem de ser o id do pagamento local, senão nada é aprovado e fica
 *   um audit de alerta (`metadata.alert = true`);
 * - o valor tem de bater para confirmar a reserva. Pago com outro valor, o Pix vira "Pix sem
 *   quarto" com o valor recebido (alerta `payment.amount_mismatch`), para o hotel estornar.
 *
 * Concorrência: a transação trava a reserva (FOR UPDATE) e só então relê o pagamento; duas
 * sincronizações da mesma aprovação se enfileiram e a segunda enxerga `APPROVED` (`NOOP`).
 * Os quartos, quando há reocupação, são travados depois, ordenados (`reoccupy`).
 *
 * Aprovação fora de `PENDING`/`EXPIRED`, ou sem quarto para reocupar: o pagamento fica
 * `APPROVED` com `orphan = true` ("Pix sem quarto"), com alerta. Nunca há estorno automático.
 */
import type { PaymentStatus, ReservationStatus } from '@/generated/prisma/enums';
import { recordAudit } from '@/modules/audit/audit';
import {
  LateDepositGuestAnonymizedError,
  LateDepositPastCheckInError,
  LateDepositRoomTakenError,
  applyDepositApproved,
} from '@/modules/reservations/deposit';
import { syncPendingBalance } from '@/modules/reservations/balance';
import { inSavepoint } from '@/modules/reservations/occupancy';
import { lockReservation } from '@/modules/reservations/shared';
import { withTenant, type TenantTx } from '@/server/db/tenant';

import { getMpAccess, markNeedsReconnect } from './mp-access';
import { MpError, type MpClient, type MpPayment } from './mp/client';
import { getMpClient } from './mp/get-client';

export type SyncOutcome =
  'CONFIRMED' | 'LATE_CONFIRMED' | 'ORPHANED' | 'NOOP' | 'REJECTED' | 'IGNORED';

export type SyncDeps = { now?: () => Date; mp?: MpClient };

type LocalPayment = {
  id: string;
  reservationId: string;
  kind: string;
  method: string;
  amount: number;
  status: PaymentStatus;
  providerStatus: string | null;
};

/**
 * Busca o pagamento no MP com o token do hotel e aplica o resultado. Sem conexão, id
 * desconhecido neste hotel ou desconhecido no MP → `IGNORED`. Token recusado (401): marca a
 * conexão `NEEDS_RECONNECT` e relança; MP fora do ar: relança (quem chama tenta de novo).
 */
export async function syncMpPayment(
  tenantId: string,
  providerPaymentId: string,
  deps: SyncDeps = {},
): Promise<SyncOutcome> {
  const clock = deps.now ?? (() => new Date());
  const access = await getMpAccess(tenantId, { now: clock });
  if (!access) return 'IGNORED';

  // Id desconhecido neste hotel: não vale nem a consulta ao MP.
  const known = await withTenant(tenantId, (tx) =>
    tx.payment.findFirst({
      where: { tenantId, providerPaymentId, method: 'PIX_MP', kind: 'DEPOSIT' },
      select: { id: true, reservationId: true },
    }),
  );
  if (!known) return 'IGNORED';

  // HTTP fora de transação.
  const mp = deps.mp ?? getMpClient();
  let remote: MpPayment;
  try {
    remote = await mp.getPayment(access.accessToken, providerPaymentId);
  } catch (error) {
    if (error instanceof MpError && error.code === 'NOT_FOUND') return 'IGNORED';
    if (error instanceof MpError && error.code === 'UNAUTHORIZED') {
      await markNeedsReconnect(tenantId, 'sync_unauthorized');
    }
    throw error;
  }

  const now = clock();
  return withTenant(tenantId, async (tx) => {
    // Reserva primeiro; o pagamento é relido depois da trava (outra sincronização pode ter
    // acabado de aplicar esta mesma aprovação).
    const reservation = await lockReservation(tx, tenantId, known.reservationId);
    const payment = await tx.payment.findFirst({
      where: { id: known.id, tenantId, providerPaymentId },
      select: {
        id: true,
        reservationId: true,
        kind: true,
        method: true,
        amount: true,
        status: true,
        providerStatus: true,
      },
    });
    if (!payment) return 'IGNORED';
    // Alerta só quando o status bruto muda: consultas repetidas não repetem o audit.
    const statusChanged = payment.providerStatus !== remote.status;
    await tx.payment.updateMany({
      where: { id: payment.id, tenantId },
      data: { lastSyncedAt: now, providerStatus: remote.status },
    });

    if (remote.externalReference !== payment.id) {
      if (statusChanged) {
        await alert(tx, 'payment.reference_mismatch', payment, {
          providerStatus: remote.status,
        });
      }
      return 'IGNORED';
    }
    return apply(tx, tenantId, { ...reservation, id: known.reservationId }, payment, remote, {
      statusChanged,
      now: clock,
    });
  });
}

async function apply(
  tx: TenantTx,
  tenantId: string,
  reservation: { id: string; code: string; status: ReservationStatus },
  payment: LocalPayment,
  remote: MpPayment,
  ctx: { statusChanged: boolean; now: () => Date },
): Promise<SyncOutcome> {
  switch (remote.status) {
    case 'approved':
      return approve(tx, tenantId, reservation, payment, remote, ctx);
    case 'rejected':
    case 'cancelled': {
      const target: PaymentStatus = remote.status === 'rejected' ? 'REJECTED' : 'EXPIRED';
      // Só um pagamento ainda aberto fecha; aprovado ou já encerrado não volta atrás.
      if (payment.status !== 'PENDING') return 'NOOP';
      await tx.payment.updateMany({
        where: { id: payment.id, tenantId, status: 'PENDING' },
        data: { status: target },
      });
      await recordAudit(tx, {
        actorUserId: null,
        action: target === 'REJECTED' ? 'payment.rejected' : 'payment.pix_expired',
        entity: 'payment',
        entityId: payment.id,
        metadata: {
          reservationId: reservation.id,
          providerStatus: remote.status,
          reason: 'provider',
        },
      });
      return 'REJECTED';
    }
    case 'refunded':
    case 'charged_back':
      // Dinheiro que voltou ao pagador pelo MP (estorno fora do app, contestação): só alerta.
      if (ctx.statusChanged) {
        await alert(tx, 'payment.provider_reversed', payment, { providerStatus: remote.status });
      }
      return 'NOOP';
    default:
      // pending, in_process, authorized, in_mediation: ainda pode mudar, nada a aplicar.
      return 'NOOP';
  }
}

async function approve(
  tx: TenantTx,
  tenantId: string,
  reservation: { id: string; code: string; status: ReservationStatus },
  payment: LocalPayment,
  remote: MpPayment,
  ctx: { statusChanged: boolean; now: () => Date },
): Promise<SyncOutcome> {
  // Já aplicado (ou já estornado): nada a fazer.
  if (payment.status === 'APPROVED' || payment.status === 'REFUNDED') return 'NOOP';
  if (remote.amountCents !== payment.amount) {
    // O dinheiro entrou, mas não com o valor do sinal: não confirma a reserva. Vira "Pix sem
    // quarto" com o valor recebido, para a equipe ver e estornar pelo MP (decisão T7-a).
    if (payment.status !== 'PENDING' || remote.amountCents <= 0) return 'IGNORED';
    await alert(tx, 'payment.amount_mismatch', payment, {
      providerStatus: remote.status,
      expected: payment.amount,
      received: remote.amountCents,
    });
    await tx.payment.updateMany({
      where: { id: payment.id, tenantId, status: 'PENDING' },
      data: {
        status: 'APPROVED',
        approvedAt: ctx.now(),
        orphan: true,
        amount: remote.amountCents,
      },
    });
    await syncPendingBalance(tx, tenantId, reservation.id);
    await alert(tx, 'payment.orphaned', payment, {
      code: reservation.code,
      reservationStatus: reservation.status,
      reason: 'amount_mismatch',
      expected: payment.amount,
      received: remote.amountCents,
    });
    return 'ORPHANED';
  }

  // O dinheiro entrou: o pagamento é APPROVED em qualquer caso (mesmo que o Pix tenha sido
  // encerrado localmente antes). O destino da reserva decide o resto.
  await tx.payment.updateMany({
    where: { id: payment.id, tenantId },
    data: { status: 'APPROVED', approvedAt: ctx.now() },
  });
  await syncPendingBalance(tx, tenantId, reservation.id);

  if (reservation.status === 'PENDING' || reservation.status === 'EXPIRED') {
    const target = { ...reservation, status: reservation.status };
    try {
      // Savepoint: uma reocupação recusada no meio (2º quarto tomado) desfaz só ela.
      const { reactivated } = await inSavepoint(tx, () =>
        applyDepositApproved(
          tx,
          tenantId,
          target,
          { kind: 'existing', id: payment.id, method: 'PIX_MP', amount: payment.amount },
          null,
          { now: ctx.now },
        ),
      );
      await recordAudit(tx, {
        actorUserId: null,
        action: 'payment.approved',
        entity: 'payment',
        entityId: payment.id,
        metadata: {
          reservationId: reservation.id,
          code: reservation.code,
          amount: payment.amount,
          late: reactivated,
        },
      });
      return reactivated ? 'LATE_CONFIRMED' : 'CONFIRMED';
    } catch (error) {
      if (error instanceof LateDepositRoomTakenError) {
        return orphan(
          tx,
          tenantId,
          reservation,
          payment,
          error.reason === 'inactive' ? 'room_inactive' : 'room_taken',
          ctx.now,
        );
      }
      if (error instanceof LateDepositPastCheckInError) {
        return orphan(tx, tenantId, reservation, payment, 'past_check_in', ctx.now);
      }
      if (error instanceof LateDepositGuestAnonymizedError) {
        return orphan(tx, tenantId, reservation, payment, 'guest_anonymized', ctx.now);
      }
      throw error;
    }
  }
  return orphan(tx, tenantId, reservation, payment, 'reservation_closed', ctx.now);
}

/** "Pix sem quarto": APPROVED + orphan, com alerta; o estorno é decisão do hotel. */
async function orphan(
  tx: TenantTx,
  tenantId: string,
  reservation: { id: string; code: string; status: ReservationStatus },
  payment: LocalPayment,
  reason: string,
  now: () => Date,
): Promise<SyncOutcome> {
  await tx.payment.updateMany({
    where: { id: payment.id, tenantId },
    data: { status: 'APPROVED', approvedAt: now(), orphan: true },
  });
  await syncPendingBalance(tx, tenantId, reservation.id);
  await alert(tx, 'payment.orphaned', payment, {
    code: reservation.code,
    reservationStatus: reservation.status,
    reason,
  });
  return 'ORPHANED';
}

async function alert(
  tx: TenantTx,
  action: string,
  payment: LocalPayment,
  metadata: Record<string, unknown>,
): Promise<void> {
  console.error(JSON.stringify({ event: action, paymentId: payment.id }));
  await recordAudit(tx, {
    actorUserId: null,
    action,
    entity: 'payment',
    entityId: payment.id,
    metadata: {
      alert: true,
      reservationId: payment.reservationId,
      amount: payment.amount,
      ...metadata,
    },
  });
}
