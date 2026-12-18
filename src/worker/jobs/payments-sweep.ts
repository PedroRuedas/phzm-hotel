import { getPlatformMp } from '@/modules/billing/platform-mp';
import {
  sweepSubscriptionPayments,
  type SubscriptionSweepResult,
} from '@/modules/billing/subscription-sync';
import { getProcessFakeMp } from '@/modules/payments/mp/get-client';
import { sweepPayments, type SweepResult } from '@/modules/payments/sweep';
import { ownerQuery, type OwnerQuery } from '@/server/db/owner';

import type { JobDeps } from '../boss';

export type PaymentsSweepResult = SweepResult & { subscriptions: SubscriptionSweepResult };

const EMPTY: SweepResult = { events: 0, pix: 0, refunds: 0, failed: 0 };

/**
 * Varredura dos pagamentos do Mercado Pago (a cada minuto): eventos do webhook pendentes, Pix
 * abertos ou encerrados localmente nas últimas 24 h e estornos pendentes, dos hotéis; e as
 * cobranças `PENDING` da assinatura, no MP da plataforma (D2). A conexão owner só descobre os
 * ids; o trabalho de cada um roda em `withTenant`.
 */
export async function runPaymentsSweep(
  deps: JobDeps,
  ownerDb: OwnerQuery = ownerQuery(),
): Promise<PaymentsSweepResult> {
  // Itens com erro ficam para o próximo minuto; não relança para o pg-boss não acumular
  // falhas a cada passada por causa de um MP fora do ar.
  // Sem app OAuth nem o MP falso do processo não há com quem conferir os Pix dos hotéis.
  const hotels =
    process.env.MP_CLIENT_ID || getProcessFakeMp() !== null
      ? await sweepPayments(ownerDb, { now: deps.now })
      : EMPTY;
  // Sem token da plataforma nem o falso, a assinatura é só manual: nada a conferir.
  const platform = getPlatformMp();
  const subscriptions = platform
    ? await sweepSubscriptionPayments(ownerDb, { now: deps.now, platform })
    : { synced: 0, failed: 0 };
  return { ...hotels, subscriptions };
}
