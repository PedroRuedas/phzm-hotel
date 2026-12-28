import { getFnrhAccess, markFnrhNeedsReconnect } from '@/modules/fnrh/access';
import { FnrhError, type FnrhClient, type FnrhCredential } from '@/modules/fnrh/api/client';
import { getFnrhClient } from '@/modules/fnrh/api/get-client';
import { FICHA_INCOMPLETA, reconcileFnrh } from '@/modules/fnrh/enqueue';
import { FNRH_DOMAIN_NAMES, type FnrhDomainName } from '@/modules/guests/fnrh-domains';
import { lockReservation } from '@/modules/reservations/shared';
import { ownerQuery, type OwnerQuery } from '@/server/db/owner';
import { withTenant } from '@/server/db/tenant';

import type { JobDeps } from '../boss';

export type FnrhDomainsRefreshResult = { upserted: number; deactivated: number };

type DomainLists = Map<FnrhDomainName, { id: string; label: string }[]>;

/** Os nove domínios com uma credencial; qualquer falha derruba a tentativa inteira. */
async function fetchAll(client: FnrhClient, cred: FnrhCredential): Promise<DomainLists> {
  const lists: DomainLists = new Map();
  for (const name of FNRH_DOMAIN_NAMES) {
    const seen = new Set<string>();
    const options = (await client.listDomain(cred, name)).flatMap((o) => {
      const id = o.id.trim();
      if (!id || seen.has(id)) return [];
      seen.add(id);
      return [{ id, label: o.label.trim() || id }];
    });
    lists.set(name, options);
  }
  return lists;
}

/**
 * Credencial do primeiro hotel conectado (ordem de id) que consegue ler os domínios; erro passa
 * para o próximo (os domínios são nacionais, §5.3.5). O governo recusar a credencial marca a
 * conexão daquele hotel como `NEEDS_RECONNECT`, como no envio.
 */
async function fetchWithAnyHotel(
  client: FnrhClient,
  tenantIds: readonly string[],
): Promise<DomainLists | null> {
  for (const tenantId of tenantIds) {
    let cred: FnrhCredential | null = null;
    try {
      cred = (await getFnrhAccess(tenantId))?.cred ?? null;
      if (!cred) continue;
      return await fetchAll(client, cred);
    } catch (err) {
      const code = err instanceof FnrhError ? err.detail : 'UNEXPECTED';
      console.error(JSON.stringify({ event: 'fnrh.domains_refresh_failed', tenantId, code }));
      if (cred && err instanceof FnrhError && err.code === 'UNAUTHORIZED') {
        await markFnrhNeedsReconnect(tenantId, 'FNRH_UNAUTHORIZED', cred).catch(() => undefined);
      }
    }
  }
  return null;
}

/**
 * Upsert dos códigos que vieram (ativos, com o rótulo e o `fetched_at` novos) e `active = false`
 * nos que sumiram, pela conexão owner (o app só lê `fnrh_domain`). Nunca apaga: há fichas
 * gravadas com o código. Lista vazia não mexe no domínio (resposta estranha do governo não
 * desativa tudo).
 */
async function writeDomain(
  ownerDb: OwnerQuery,
  domain: FnrhDomainName,
  options: readonly { id: string; label: string }[],
  now: Date,
): Promise<FnrhDomainsRefreshResult> {
  if (options.length === 0) {
    console.error(JSON.stringify({ event: 'fnrh.domains_refresh_empty', domain, code: 'EMPTY' }));
    return { upserted: 0, deactivated: 0 };
  }
  const values: unknown[] = [domain, now.toISOString()];
  const tuples = options.map((o) => {
    values.push(o.id, o.label);
    return `($1, $${values.length - 1}, $${values.length}, true, $2::timestamptz)`;
  });
  const upserted = await ownerDb.query(
    `insert into fnrh_domain (domain, code, label, active, fetched_at)
     values ${tuples.join(', ')}
     on conflict (domain, code) do update
       set label = excluded.label, active = true, fetched_at = excluded.fetched_at
     returning code`,
    values,
  );
  const codes = options.map((o) => o.id);
  const placeholders = codes.map((_, i) => `$${i + 2}`).join(', ');
  const deactivated = await ownerDb.query(
    `update fnrh_domain set active = false
      where domain = $1 and active and code not in (${placeholders})
      returning code`,
    [domain, ...codes],
  );
  return { upserted: upserted.rows.length, deactivated: deactivated.rows.length };
}

/**
 * Reservas do hotel com linha `BLOCKED`/`FICHA_INCOMPLETA`: um código que voltou a valer pode
 * ter completado a ficha. Cada uma travada (a mesma trava da ficha e do check-in), em ordem de
 * id, e recalculada pelo `reconcileFnrh`.
 */
async function reconcileIncomplete(tenantId: string, now: Date): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    const rows = await tx.fnrhSubmission.findMany({
      where: { tenantId, status: 'BLOCKED', lastError: FICHA_INCOMPLETA },
      select: { reservationId: true },
      distinct: ['reservationId'],
      orderBy: { reservationId: 'asc' },
    });
    for (const row of rows) {
      await lockReservation(tx, tenantId, row.reservationId);
      await reconcileFnrh(tx, tenantId, row.reservationId, { now });
    }
  });
}

/**
 * `fnrh.domains-refresh` (diário, 05:00, §5.4.1): atualiza o cache global `fnrh_domain` com os
 * domínios da API, usando a credencial de qualquer hotel conectado. A conexão owner descobre os
 * hotéis e escreve a tabela global; credencial e recálculo dos envios rodam em `withTenant`.
 * Código inativo que voltou: recalcula os envios travados por ficha incompleta em cada hotel.
 */
export async function runFnrhDomainsRefresh(
  deps: JobDeps,
  ownerDb: OwnerQuery = ownerQuery(),
): Promise<FnrhDomainsRefreshResult> {
  const result: FnrhDomainsRefreshResult = { upserted: 0, deactivated: 0 };
  const client = deps.fnrh === undefined ? getFnrhClient() : deps.fnrh;
  if (!client) return result;
  const now = deps.now();
  const { rows: tenants } = await ownerDb.query<{ id: string }>(
    'select id from tenant order by id',
  );
  const tenantIds = tenants.map((t) => t.id);
  const lists = await fetchWithAnyHotel(client, tenantIds);
  if (!lists) return result;

  const { rows: inactive } = await ownerDb.query<{ domain: string; code: string }>(
    'select domain, code from fnrh_domain where not active',
  );
  for (const name of FNRH_DOMAIN_NAMES) {
    const r = await writeDomain(ownerDb, name, lists.get(name) ?? [], now);
    result.upserted += r.upserted;
    result.deactivated += r.deactivated;
  }

  const reactivated = inactive.some((row) =>
    (lists.get(row.domain as FnrhDomainName) ?? []).some((o) => o.id === row.code),
  );
  if (!reactivated) return result;
  for (const tenantId of tenantIds) {
    try {
      await reconcileIncomplete(tenantId, now);
    } catch {
      console.error(
        JSON.stringify({ event: 'fnrh.domains_reconcile_failed', tenantId, code: 'UNEXPECTED' }),
      );
    }
  }
  return result;
}
