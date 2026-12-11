/**
 * Encerra os Pix do Mercado Pago ainda abertos (`PIX_MP` + `PENDING`) de um hotel, ou de uma
 * reserva só (`reservationId`). Usado ao desconectar a conta e, na Fase 3B, sempre que uma
 * reserva deixa de esperar o Pix (confirmação manual, cancelamento).
 *
 * Ordem: lê os abertos numa transação curta, chama o MP fora de transação (melhor esforço:
 * o MP fora do ar não impede encerrar localmente) e grava cada um numa transação que trava a
 * reserva primeiro, como toda transição de dinheiro. Um Pix que o MP diz já aprovado NÃO
 * vira `EXPIRED`: fica `PENDING` para a sincronização aplicar a verdade do MP.
 */
import { recordAudit } from '@/modules/audit/audit';
import { lockReservation } from '@/modules/reservations/shared';
import { withTenant } from '@/server/db/tenant';

import { getMpAccess } from './mp-access';
import { MpError, type MpClient, type MpPaymentStatus } from './mp/client';
import { getMpClient } from './mp/get-client';

/** Status do MP em que o dinheiro entrou (ou está entrando): não se expira localmente. */
const MONEY_IN: ReadonlySet<MpPaymentStatus> = new Set([
  'approved',
  'authorized',
  'in_process',
  'in_mediation',
]);

export type CancelOpenPixOptions = {
  /** Só os Pix desta reserva; sem ele, todos os abertos do hotel. */
  reservationId?: string;
  /**
   * Token para cancelar no MP. `undefined`: usa o da conexão (`getMpAccess`). `null`: não
   * chama o MP (só encerra localmente).
   */
  accessToken?: string | null;
  /** Motivo curto gravado no audit, ex.: 'disconnected'. */
  reason: string;
  actorUserId: string | null;
};

export type CancelOpenPixResult = {
  /** Pagamentos locais que viraram `EXPIRED`. */
  expired: number;
  /** Pagamentos que ficaram `PENDING` porque o MP já os aprovou. */
  kept: number;
};

type Outcome = { providerStatus: string | null; keep: boolean };

async function cancelAtMp(mp: MpClient, accessToken: string, mpId: string): Promise<Outcome> {
  try {
    const p = await mp.cancelPayment(accessToken, mpId);
    return { providerStatus: p.status, keep: MONEY_IN.has(p.status) };
  } catch (error) {
    // 400 = não está mais pendente no MP: confere se o dinheiro entrou antes de expirar.
    if (error instanceof MpError && error.code === 'BAD_REQUEST') {
      try {
        const p = await mp.getPayment(accessToken, mpId);
        return { providerStatus: p.status, keep: MONEY_IN.has(p.status) };
      } catch {
        return { providerStatus: null, keep: false };
      }
    }
    // MP fora do ar ou token recusado: o Pix vence sozinho no MP; aqui ele só fecha.
    return { providerStatus: null, keep: false };
  }
}

export async function cancelOpenPix(
  tenantId: string,
  opts: CancelOpenPixOptions,
  deps: { mp?: MpClient } = {},
): Promise<CancelOpenPixResult> {
  const open = await withTenant(tenantId, (tx) =>
    tx.payment.findMany({
      where: {
        tenantId,
        method: 'PIX_MP',
        kind: { not: 'REFUND' },
        status: 'PENDING',
        ...(opts.reservationId ? { reservationId: opts.reservationId } : {}),
      },
      orderBy: { id: 'asc' },
      select: { id: true, reservationId: true, providerPaymentId: true },
    }),
  );
  if (open.length === 0) return { expired: 0, kept: 0 };

  const accessToken =
    opts.accessToken === undefined
      ? ((await getMpAccess(tenantId))?.accessToken ?? null)
      : opts.accessToken;
  const mp =
    accessToken && open.some((p) => p.providerPaymentId) ? (deps.mp ?? getMpClient()) : null;

  let expired = 0;
  let kept = 0;
  for (const payment of open) {
    const outcome: Outcome =
      mp && accessToken && payment.providerPaymentId
        ? await cancelAtMp(mp, accessToken, payment.providerPaymentId)
        : { providerStatus: null, keep: false };
    if (outcome.keep) {
      kept += 1;
      continue;
    }
    const changed = await withTenant(tenantId, async (tx) => {
      await lockReservation(tx, tenantId, payment.reservationId);
      const { count } = await tx.payment.updateMany({
        where: { id: payment.id, tenantId, kind: { not: 'REFUND' }, status: 'PENDING' },
        data: {
          status: 'EXPIRED',
          ...(outcome.providerStatus ? { providerStatus: outcome.providerStatus } : {}),
        },
      });
      if (count === 0) return false;
      await recordAudit(tx, {
        actorUserId: opts.actorUserId,
        action: 'payment.pix_expired',
        entity: 'payment',
        entityId: payment.id,
        metadata: { reservationId: payment.reservationId, reason: opts.reason },
      });
      return true;
    });
    if (changed) expired += 1;
  }
  return { expired, kept };
}

/**
 * A reserva deixou de esperar o Pix (sinal confirmado à mão, reserva cancelada): encerra os
 * PIX_MP abertos dela, DEPOIS do commit da ação. Melhor esforço: a ação já aconteceu, então
 * uma falha aqui (banco, MP) só é registrada; a varredura e a sincronização cuidam do resto.
 */
export async function closeOpenPix(
  tenantId: string,
  reservationId: string,
  reason: string,
  actorUserId: string | null,
  deps: { mp?: MpClient } = {},
): Promise<void> {
  try {
    await cancelOpenPix(tenantId, { reservationId, reason, actorUserId }, deps);
  } catch (error) {
    const code = error instanceof MpError ? error.code : 'UNEXPECTED';
    console.error(JSON.stringify({ event: 'payments.close_open_pix_failed', tenantId, code }));
  }
}
