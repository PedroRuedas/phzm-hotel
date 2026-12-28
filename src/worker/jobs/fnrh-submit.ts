import { getFnrhClient } from '@/modules/fnrh/api/get-client';
import { submitTenantFnrh } from '@/modules/fnrh/submit';
import { ownerQuery, type OwnerQuery } from '@/server/db/owner';

import type { JobDeps } from '../boss';
import { reportJobAlert } from '../sentry';

export type FnrhSubmitResult = { sent: number; failed: number; blocked: number };

/**
 * `fnrh.submit` (a cada minuto, §5.3.3): envia a fila FNRH de cada hotel, inclusive dos
 * suspensos (a ficha é obrigação legal). A conexão owner só descobre os hotéis
 * (`select id from tenant`); a credencial (`getFnrhAccess`) e a fila rodam em `withTenant` (a
 * `fnrh_submission` não tem política para o owner). Sem FNRH no servidor, nada roda. Erro
 * inesperado num hotel vai para o log (só o código) e não para os outros. `UNAUTHORIZED` manda
 * um alerta por hotel por passada ao Sentry, só com `{ event, tenantId, code }` (§7.4).
 */
export async function runFnrhSubmit(
  deps: JobDeps,
  ownerDb: OwnerQuery = ownerQuery(),
): Promise<FnrhSubmitResult> {
  const result: FnrhSubmitResult = { sent: 0, failed: 0, blocked: 0 };
  const client = deps.fnrh === undefined ? getFnrhClient() : deps.fnrh;
  if (!client) return result;
  const now = deps.now();
  const { rows } = await ownerDb.query<{ id: string }>('select id from tenant order by id');
  for (const { id: tenantId } of rows) {
    try {
      const r = await submitTenantFnrh(tenantId, client, now);
      result.sent += r.sent;
      result.failed += r.failed;
      result.blocked += r.blocked;
      if (r.unauthorized) {
        console.error(
          JSON.stringify({ event: 'fnrh.submit', tenantId, code: 'FNRH_UNAUTHORIZED' }),
        );
        reportJobAlert(new Error('FNRH_UNAUTHORIZED'), {
          event: 'fnrh.submit',
          tenantId,
          code: 'FNRH_UNAUTHORIZED',
        });
      }
    } catch {
      console.error(JSON.stringify({ event: 'fnrh.submit_failed', tenantId, code: 'UNEXPECTED' }));
    }
  }
  return result;
}
