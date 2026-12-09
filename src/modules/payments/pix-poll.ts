/**
 * Conferência do Pix do MP pela tela do hóspede: a consulta de status (polling) de uma
 * reserva `PENDING` sincroniza o Pix aberto dela com o MP antes de responder, no máximo uma
 * vez a cada 10 s por pagamento. Assim a reserva se confirma na tela mesmo sem webhook (o MP
 * não alcança `localhost`, ou a notificação se perdeu).
 *
 * Nunca lança: MP fora do ar, token recusado ou erro inesperado só são registrados, e a tela
 * responde com o estado atual (a varredura do worker tenta de novo).
 */
import { withTenant } from '@/server/db/tenant';

import { syncMpPayment, type SyncDeps } from './sync';
import { errorCode } from './webhook';

/** Intervalo mínimo entre duas consultas ao MP do mesmo Pix pela tela. */
export const POLL_SYNC_INTERVAL_MS = 10_000;

/**
 * Sincroniza os Pix do MP abertos da reserva cuja última consulta tem mais de 10 s (ou nunca
 * houve). Um Pix `PENDING` que o MP já diz `approved` (valor divergente, à espera do hotel)
 * não é consultado. A "posse" da consulta é tomada atualizando `last_synced_at` antes do
 * HTTP: duas telas ao mesmo tempo não consultam o MP duas vezes. Devolve se consultou algo.
 */
export async function syncStalePixForReservation(
  tenantId: string,
  reservationId: string,
  deps: SyncDeps = {},
): Promise<boolean> {
  const clock = deps.now ?? (() => new Date());
  const now = clock();
  const stale = {
    OR: [
      { lastSyncedAt: null },
      { lastSyncedAt: { lt: new Date(now.getTime() - POLL_SYNC_INTERVAL_MS) } },
    ],
  };
  const claimed = await withTenant(tenantId, async (tx) => {
    const rows = await tx.payment.findMany({
      where: {
        tenantId,
        reservationId,
        kind: 'DEPOSIT',
        method: 'PIX_MP',
        status: 'PENDING',
        providerPaymentId: { not: null },
        AND: [{ OR: [{ providerStatus: null }, { providerStatus: { not: 'approved' } }] }, stale],
      },
      orderBy: { id: 'asc' },
      select: { id: true, providerPaymentId: true },
    });
    const ids: string[] = [];
    for (const row of rows) {
      // Releitura sob trava da linha: quem chegou depois vê o horário novo e desiste.
      const { count } = await tx.payment.updateMany({
        where: { id: row.id, tenantId, ...stale },
        data: { lastSyncedAt: now },
      });
      if (count > 0 && row.providerPaymentId) ids.push(row.providerPaymentId);
    }
    return ids;
  });

  for (const providerPaymentId of claimed) {
    try {
      await syncMpPayment(tenantId, providerPaymentId, deps);
    } catch (error) {
      console.error(
        JSON.stringify({ event: 'payments.poll_sync_failed', tenantId, code: errorCode(error) }),
      );
    }
  }
  return claimed.length > 0;
}
