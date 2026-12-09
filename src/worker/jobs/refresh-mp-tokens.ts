import { refreshExpiringTokens } from '@/modules/payments/mp-access';
import { getProcessFakeMp } from '@/modules/payments/mp/get-client';
import { ownerQuery, type OwnerQuery } from '@/server/db/owner';

import type { JobDeps } from '../boss';

/**
 * Renova os tokens do Mercado Pago que vencem em até 30 dias (diário). A conexão owner só
 * descobre os hotéis; o trabalho de cada um roda em `withTenant`.
 */
export async function runRefreshMpTokens(
  deps: JobDeps,
  ownerDb: OwnerQuery = ownerQuery(),
): Promise<{ refreshed: number; failed: number }> {
  // Sem app OAuth nem o MP falso do processo não há o que renovar (a conta de teste não tem
  // refresh token). `getProcessFakeMp` aplica a mesma regra do cliente: um MP_FAKE=1 esquecido
  // em produção não vira um erro diário.
  if (!process.env.MP_CLIENT_ID && getProcessFakeMp() === null) return { refreshed: 0, failed: 0 };
  const result = await refreshExpiringTokens(ownerDb, { now: deps.now });
  // Os outros hotéis já foram renovados; falhar aqui só faz o pg-boss registrar o problema.
  if (result.failed > 0) throw new Error(`${result.failed} hotel(is) sem renovar o token do MP`);
  return result;
}
