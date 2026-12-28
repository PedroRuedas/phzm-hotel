import { FnrhError } from '@/modules/fnrh/api/client';
import { getFnrhClient } from '@/modules/fnrh/api/get-client';
import { importTenantPrecheckins, type FnrhImportCounts } from '@/modules/fnrh/import';
import { ownerQuery, type OwnerQuery } from '@/server/db/owner';

import type { JobDeps } from '../boss';

/**
 * `fnrh.import-precheckins` (a cada 30 min, §5.3.6): traz os pré-check-ins do gov.br para a ficha
 * dos hóspedes que casam, em cada hotel conectado. A conexão owner só descobre os hotéis
 * (`select id from tenant`); o resto roda em `withTenant` (`importTenantPrecheckins`). Sem FNRH
 * no servidor, nada roda. Erro num hotel vai para o log (só o código) e não para os outros.
 */
export async function runFnrhImportPrecheckins(
  deps: JobDeps,
  ownerDb: OwnerQuery = ownerQuery(),
): Promise<FnrhImportCounts> {
  const result: FnrhImportCounts = { imported: 0, unmatched: 0, ambiguous: 0 };
  const client = deps.fnrh === undefined ? getFnrhClient() : deps.fnrh;
  if (!client) return result;
  const now = deps.now();
  const { rows } = await ownerDb.query<{ id: string }>('select id from tenant order by id');
  for (const { id: tenantId } of rows) {
    try {
      const counts = await importTenantPrecheckins(tenantId, client, now);
      if (!counts) continue;
      result.imported += counts.imported;
      result.unmatched += counts.unmatched;
      result.ambiguous += counts.ambiguous;
    } catch (err) {
      const code = err instanceof FnrhError ? err.detail : 'UNEXPECTED';
      console.error(JSON.stringify({ event: 'fnrh.import_precheckins_failed', tenantId, code }));
    }
  }
  return result;
}
