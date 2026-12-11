/**
 * Varredura dos pagamentos do Mercado Pago (job `payments.sweep` do worker, a cada minuto):
 * a rede de segurança dos gatilhos da sincronização. Para cada hotel:
 * 1. `webhook_event` não processado com menos de 10 tentativas (o webhook falhou ou estourou
 *    o prazo): sincroniza o pagamento e marca o evento;
 * 2. Pix do MP `PENDING` com id do MP e até 24 h depois do vencimento: sincroniza (webhook
 *    perdido, ou o MP não alcança a URL);
 * 3. Pix do MP `EXPIRED`/`REJECTED` localmente nas mesmas 24 h, cujo status no MP ainda não é
 *    final: um Pix encerrado aqui enquanto o MP estava fora do ar ainda pode ser pago lá;
 * 4. estornos `PENDING`: consulta ou envia o estorno com a chave de idempotência local.
 *
 * Um Pix cujo status no MP já é final (`approved`, `rejected`, `cancelled`, `refunded`,
 * `charged_back`) não é consultado de novo: nada mais muda no MP. Isso inclui o `PENDING`
 * que o MP diz `approved` com valor divergente, que espera o hotel e não o MP.
 *
 * A conexão owner só descobre os ids dos hotéis (tabela `tenant`); todo o resto roda em
 * `withTenant`. Cada item tem o seu try/catch: um hotel ou um pagamento com erro não para os
 * outros.
 */
import type { OwnerQuery } from '@/server/db/owner';
import { withTenant } from '@/server/db/tenant';

import { executePendingRefunds } from './refund-mp';
import { syncMpPayment, type SyncDeps } from './sync';
import { errorCode } from './webhook';

/** Tentativas de um evento do webhook antes de desistir (o Pix ainda é varrido pelo item 2). */
export const MAX_EVENT_ATTEMPTS = 10;
/** Por quanto tempo depois do vencimento um Pix ainda é conferido no MP. */
export const SWEEP_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Eventos por hotel numa passada (o resto fica para o próximo minuto). */
const EVENT_BATCH = 50;
/** Pix por hotel numa passada. */
const PIX_BATCH = 200;
/** Status do MP que não mudam mais. */
const MP_FINAL_STATUSES = ['approved', 'rejected', 'cancelled', 'refunded', 'charged_back'];

export type SweepDeps = SyncDeps & {
  /**
   * Substitui a varredura de estornos em testes. Devolve quantos tratou.
   */
  processRefunds?: (tenantId: string) => Promise<number>;
};

export type SweepResult = {
  /** Eventos do webhook processados. */
  events: number;
  /** Pix sincronizados (abertos e encerrados localmente). */
  pix: number;
  /** Estornos tratados. */
  refunds: number;
  /** Hotéis ou itens com erro (ficam para a próxima passada). */
  failed: number;
};

function logFailure(tenantId: string, step: string, error: unknown): void {
  console.error(
    JSON.stringify({ event: 'payments.sweep_failed', tenantId, step, code: errorCode(error) }),
  );
}

async function sweepTenant(
  tenantId: string,
  deps: SweepDeps,
  now: Date,
  result: SweepResult,
): Promise<void> {
  // Ids do MP já sincronizados nesta passada: evento e Pix do mesmo id consultam uma vez.
  const synced = new Set<string>();

  // 1. Eventos do webhook pendentes.
  const events = await withTenant(tenantId, (tx) =>
    tx.webhookEvent.findMany({
      where: {
        tenantId,
        topic: 'payment',
        processedAt: null,
        attempts: { lt: MAX_EVENT_ATTEMPTS },
      },
      orderBy: [{ receivedAt: 'asc' }, { id: 'asc' }],
      take: EVENT_BATCH,
      select: { id: true, dataId: true },
    }),
  );
  for (const event of events) {
    let lastError: string | null = null;
    try {
      if (!synced.has(event.dataId)) {
        await syncMpPayment(tenantId, event.dataId, deps);
        synced.add(event.dataId);
      }
    } catch (error) {
      lastError = errorCode(error);
      result.failed += 1;
      logFailure(tenantId, 'event', error);
    }
    try {
      await withTenant(tenantId, (tx) =>
        tx.webhookEvent.updateMany({
          where: { id: event.id, tenantId, processedAt: null },
          data: {
            attempts: { increment: 1 },
            ...(lastError ? { lastError } : { processedAt: now, lastError: null }),
          },
        }),
      );
      if (!lastError) result.events += 1;
    } catch (error) {
      result.failed += 1;
      logFailure(tenantId, 'event_mark', error);
    }
  }

  // 2 e 3. Pix abertos e Pix encerrados localmente com status do MP ainda não final.
  const pixes = await withTenant(tenantId, (tx) =>
    tx.payment.findMany({
      where: {
        tenantId,
        kind: 'DEPOSIT',
        method: 'PIX_MP',
        status: { in: ['PENDING', 'EXPIRED', 'REJECTED'] },
        providerPaymentId: { not: null },
        expiresAt: { gt: new Date(now.getTime() - SWEEP_WINDOW_MS) },
        OR: [{ providerStatus: null }, { providerStatus: { notIn: MP_FINAL_STATUSES } }],
      },
      orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }],
      take: PIX_BATCH,
      select: { providerPaymentId: true },
    }),
  );
  for (const { providerPaymentId } of pixes) {
    if (!providerPaymentId || synced.has(providerPaymentId)) continue;
    try {
      await syncMpPayment(tenantId, providerPaymentId, deps);
      synced.add(providerPaymentId);
      result.pix += 1;
    } catch (error) {
      result.failed += 1;
      logFailure(tenantId, 'pix', error);
    }
  }

  // 4. Estornos pendentes.
  try {
    result.refunds += deps.processRefunds
      ? await deps.processRefunds(tenantId)
      : await executePendingRefunds(tenantId, deps, (refundId) => {
          result.failed += 1;
          console.error(
            JSON.stringify({ event: 'payments.sweep_failed', tenantId, step: 'refund', refundId }),
          );
        });
  } catch (error) {
    result.failed += 1;
    logFailure(tenantId, 'refunds', error);
  }
}

/** Uma passada da varredura em todos os hotéis. Devolve as contagens. */
export async function sweepPayments(
  ownerDb: OwnerQuery,
  deps: SweepDeps = {},
): Promise<SweepResult> {
  const now = (deps.now ?? (() => new Date()))();
  const { rows } = await ownerDb.query<{ id: string }>('select id from tenant order by id');
  const result: SweepResult = { events: 0, pix: 0, refunds: 0, failed: 0 };
  for (const { id: tenantId } of rows) {
    try {
      await sweepTenant(tenantId, deps, now, result);
    } catch (error) {
      result.failed += 1;
      logFailure(tenantId, 'tenant', error);
    }
  }
  return result;
}
