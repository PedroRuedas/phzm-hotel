import { getProcessFakeMp } from '@/modules/payments/mp/get-client';
import { sweepPayments, type SweepResult } from '@/modules/payments/sweep';
import { ownerQuery, type OwnerQuery } from '@/server/db/owner';

import type { JobDeps } from '../boss';

/**
 * Varredura dos pagamentos do Mercado Pago (a cada minuto): eventos do webhook pendentes, Pix
 * abertos ou encerrados localmente nas últimas 24 h e estornos pendentes. A conexão owner só
 * descobre os hotéis; o trabalho de cada um roda em `withTenant`.
 */
export async function runPaymentsSweep(
  deps: JobDeps,
  ownerDb: OwnerQuery = ownerQuery(),
): Promise<SweepResult> {
  // Sem app OAuth nem o MP falso do processo não há com quem conferir (como na renovação).
  if (!process.env.MP_CLIENT_ID && getProcessFakeMp() === null) {
    return { events: 0, pix: 0, refunds: 0, failed: 0 };
  }
  // Itens com erro ficam para o próximo minuto; não relança para o pg-boss não acumular
  // falhas a cada passada por causa de um MP fora do ar.
  return sweepPayments(ownerDb, { now: deps.now });
}
