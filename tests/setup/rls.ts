import type pg from 'pg';

/**
 * Lista as tabelas de tenant (as que têm coluna `tenant_id`, mais a própria `tenant`)
 * que descumprem alguma regra estrutural: RLS habilitado, RLS forçado, policy
 * `tenant_isolation` e FK de `tenant_id` para `tenant` com ON DELETE RESTRICT.
 * A `tenant` usa o próprio `id` como chave, então não tem a regra da FK.
 */
export async function findRlsViolations(owner: pg.Client, schema = 'public'): Promise<string[]> {
  const { rows } = await owner.query<{ relname: string }>(
    `select c.relname
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = $1
        and c.relkind in ('r', 'p')
        and (
          c.relname = 'tenant'
          or exists (
            select 1 from pg_attribute a
             where a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped
          )
        )
        and (
          not c.relrowsecurity
          or not c.relforcerowsecurity
          or not exists (
            select 1 from pg_policy p
             where p.polrelid = c.oid and p.polname = 'tenant_isolation'
          )
          or (
            c.relname <> 'tenant'
            and not exists (
              select 1
                from pg_constraint k
                join pg_attribute a on a.attrelid = k.conrelid and a.attname = 'tenant_id'
               where k.conrelid = c.oid
                 and k.contype = 'f'
                 and k.conkey = array[a.attnum]
                 and k.confrelid = 'public.tenant'::regclass
                 and k.confdeltype = 'r'
            )
          )
        )
      order by c.relname`,
    [schema],
  );
  return rows.map((r) => r.relname);
}
