import { syncTenantFeeds, type SyncDeps } from '@/modules/ical/sync';
import { ownerQuery, type OwnerQuery } from '@/server/db/owner';

import type { JobDeps } from '../boss';

/**
 * Sincroniza os calendários externos de todos os hotéis (a cada 15 min, D10). A conexão
 * owner só descobre os hotéis (`ical_feed` tem RLS forçada); o trabalho de cada um roda em
 * `withTenant`. Erro num calendário vai para o log e não para os outros; nunca relança, para
 * o pg-boss não acumular falhas por causa de uma OTA fora do ar.
 */
export async function runIcalSync(
  deps: JobDeps,
  ownerDb: OwnerQuery = ownerQuery(),
  fetch?: SyncDeps['fetch'],
): Promise<{ feeds: number; failed: number }> {
  const { rows } = await ownerDb.query<{ id: string }>('select id from tenant order by id');
  const result = { feeds: 0, failed: 0 };
  for (const { id: tenantId } of rows) {
    try {
      result.feeds += await syncTenantFeeds(
        tenantId,
        { now: deps.now, ...(fetch ? { fetch } : {}) },
        (feedId) => {
          result.failed += 1;
          console.error(JSON.stringify({ event: 'ical.sync_failed', tenantId, feedId }));
        },
      );
    } catch {
      result.failed += 1;
      console.error(JSON.stringify({ event: 'ical.sync_failed', tenantId }));
    }
  }
  return result;
}
