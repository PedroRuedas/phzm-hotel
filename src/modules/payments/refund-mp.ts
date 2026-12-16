import type { PaymentStatus } from '@/generated/prisma/enums';
import { recordAudit } from '@/modules/audit/audit';
import { syncPendingBalance } from '@/modules/reservations/balance';
import { lockReservation } from '@/modules/reservations/shared';
import { withTenant } from '@/server/db/tenant';

import { getMpAccess, markNeedsReconnect, type MpAccessDeps } from './mp-access';
import { MpError } from './mp/client';
import { getMpClient } from './mp/get-client';

const RECONNECT = 'Reconecte a conta do MP que recebeu este Pix ou registre a devolução manual';
const RECONNECT_PENDING = 'Reconecte a conta do MP que recebeu este Pix para confirmar o estorno.';
const CHECK_PENDING = 'O Mercado Pago ainda não confirmou o resultado deste estorno.';
const PENDING_MP_REFUND = { kind: 'REFUND', method: 'PIX_MP', status: 'PENDING' } as const;
/** Maior que o timeout HTTP. Após uma queda, a varredura pode assumir com a mesma chave. */
const EXECUTION_TIMEOUT_MS = 30_000;

interface RefundResult {
  status: Extract<PaymentStatus, 'PENDING' | 'APPROVED' | 'REJECTED'>;
  providerStatus?: string;
  providerRefundId?: string;
  lastError: string | null;
  /** Só no `APPROVED`: quando o MP confirmou o estorno (vale no saldo a partir daí). */
  approvedAt?: Date;
}

async function claimRefund(tenantId: string, refundPaymentId: string, startedAt: Date) {
  const where = { tenantId, id: refundPaymentId, ...PENDING_MP_REFUND };
  return withTenant(tenantId, async (tx) => {
    const ref = await tx.payment.findFirst({ where, select: { reservationId: true } });
    if (!ref) return null;
    await lockReservation(tx, tenantId, ref.reservationId);
    const [refund] = await tx.payment.updateManyAndReturn({
      where: {
        ...where,
        OR: [
          { lastSyncedAt: null },
          { lastSyncedAt: { lte: new Date(startedAt.getTime() - EXECUTION_TIMEOUT_MS) } },
        ],
      },
      data: { lastSyncedAt: startedAt },
      select: {
        amount: true,
        reservationId: true,
        providerRefundId: true,
        refundSubmittedAt: true,
        confirmedByUserId: true,
        refundOf: { select: { providerPaymentId: true, providerAccountId: true } },
      },
    });
    return refund ?? null;
  });
}

/** A intenção já foi confirmada no banco. A rede fica entre transações curtas. */
export async function executeRefund(
  tenantId: string,
  refundPaymentId: string,
  deps: MpAccessDeps = {},
): Promise<boolean> {
  const clock = deps.now ?? (() => new Date());
  const startedAt = clock();
  const refund = await claimRefund(tenantId, refundPaymentId, startedAt);
  if (!refund) return false;
  const {
    amount,
    reservationId,
    refundOf,
    refundSubmittedAt,
    providerRefundId,
    confirmedByUserId,
  } = refund;
  const where = { tenantId, id: refundPaymentId, ...PENDING_MP_REFUND, lastSyncedAt: startedAt };
  const alreadySent = Boolean(refundSubmittedAt || providerRefundId);

  async function resolve(): Promise<RefundResult | undefined> {
    const access = await getMpAccess(tenantId, deps);
    if (!refundOf?.providerPaymentId || !access || access.mpUserId !== refundOf.providerAccountId) {
      return alreadySent
        ? { status: 'PENDING', lastError: RECONNECT_PENDING }
        : { status: 'REJECTED', lastError: RECONNECT };
    }

    const mp = deps.mp ?? getMpClient();
    if (!alreadySent) {
      // Persiste a possibilidade de o MP aceitar o POST mesmo se a resposta ou este processo cair.
      const { count } = await withTenant(tenantId, async (tx) => {
        await lockReservation(tx, tenantId, reservationId);
        return tx.payment.updateMany({ where, data: { refundSubmittedAt: startedAt } });
      });
      if (count === 0) return;
    }

    let result;
    try {
      result = providerRefundId
        ? await mp.getRefund(access.accessToken, refundOf.providerPaymentId, providerRefundId)
        : await mp.refund(access.accessToken, refundOf.providerPaymentId, {
            amountCents: amount,
            idempotencyKey: refundPaymentId,
          });
    } catch (error) {
      if (!(error instanceof MpError)) throw error;
      if (error.code === 'UNAVAILABLE') return;
      const needsReconnect = error.code === 'UNAUTHORIZED';
      if (needsReconnect) await markNeedsReconnect(tenantId, 'refund_unauthorized', access);
      // Uma falha ao consultar, ou ao repetir um POST sem resposta, não confirma recusa.
      if (alreadySent) {
        return { status: 'PENDING', lastError: needsReconnect ? RECONNECT_PENDING : CHECK_PENDING };
      }
      return {
        status: 'REJECTED',
        providerStatus: error.code,
        lastError: needsReconnect ? RECONNECT : 'O Mercado Pago recusou a solicitação de estorno.',
      };
    }

    if (providerRefundId && result.id !== providerRefundId) {
      return { status: 'PENDING', lastError: CHECK_PENDING };
    }
    const provider = { providerRefundId: result.id || undefined, providerStatus: result.status };
    if (result.status === 'rejected' || result.status === 'cancelled') {
      return {
        ...provider,
        status: 'REJECTED',
        lastError:
          result.status === 'rejected'
            ? 'O Mercado Pago recusou o estorno.'
            : 'O Mercado Pago cancelou o estorno.',
      };
    }
    if (result.status === 'approved') {
      return result.id && result.amountCents === amount
        ? { ...provider, status: 'APPROVED', approvedAt: clock(), lastError: null }
        : { ...provider, status: 'PENDING', lastError: CHECK_PENDING };
    }
    return { ...provider, status: 'PENDING', lastError: null };
  }

  let result: RefundResult | undefined;
  try {
    result = await resolve();
  } finally {
    await withTenant(tenantId, async (tx) => {
      await lockReservation(tx, tenantId, reservationId);
      const { count } = await tx.payment.updateMany({
        where,
        data: { ...result, lastSyncedAt: null },
      });
      if (count === 0 || !result || result.status === 'PENDING') return;
      if (result.status === 'APPROVED') await syncPendingBalance(tx, tenantId, reservationId);
      await recordAudit(tx, {
        actorUserId: confirmedByUserId,
        action: result.status === 'APPROVED' ? 'refund.sent' : 'refund.failed',
        entity: 'payment',
        entityId: refundPaymentId,
        metadata: {
          reservationId,
          amount,
          providerStatus: result.providerStatus ?? null,
          lastError: result.lastError,
        },
      });
    });
  }
  return true;
}

/** Um erro em um estorno não impede a execução dos outros. Os pendentes voltam à varredura. */
export async function executeRefunds(
  tenantId: string,
  refundPaymentIds: readonly string[],
  deps: MpAccessDeps = {},
  onError: (refundId: string) => void = (refundId) => {
    console.error(JSON.stringify({ event: 'refund.execution_failed', tenantId, refundId }));
  },
): Promise<number> {
  let processed = 0;
  for (const id of refundPaymentIds) {
    try {
      if (await executeRefund(tenantId, id, deps)) processed += 1;
    } catch {
      onError(id);
    }
  }
  return processed;
}

export async function executePendingRefunds(
  tenantId: string,
  deps: MpAccessDeps = {},
  onError?: (refundId: string) => void,
): Promise<number> {
  const pending = await withTenant(tenantId, (tx) =>
    tx.payment.findMany({
      where: { tenantId, ...PENDING_MP_REFUND },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true },
    }),
  );
  return executeRefunds(
    tenantId,
    pending.map(({ id }) => id),
    deps,
    onError,
  );
}
