import { randomUUID } from 'node:crypto';

import type pg from 'pg';

export interface TenantOverrides {
  id?: string;
  slug?: string;
  name?: string;
}

/**
 * Cria `organization` + `tenant` (mesmo id) pela conexão owner. O owner é dono
 * das tabelas e é superuser no banco de teste, então ignora RLS.
 */
export async function createTenantAsOwner(
  owner: pg.Client,
  overrides: TenantOverrides = {},
): Promise<{ id: string; slug: string }> {
  const id = overrides.id ?? randomUUID();
  const slug = overrides.slug ?? `hotel-${id.slice(0, 8)}`;
  const name = overrides.name ?? `Hotel ${slug}`;
  await owner.query(
    `insert into organization (id, name, slug, created_at) values ($1, $2, $3, now())`,
    [id, name, slug],
  );
  await owner.query(
    `insert into tenant (id, slug, name, trial_ends_at) values ($1, $2, $3, now() + interval '30 days')`,
    [id, slug, name],
  );
  return { id, slug };
}

/** Remove a organization (tenant e audit_log caem em cascata). */
export async function deleteTenantAsOwner(owner: pg.Client, id: string): Promise<void> {
  await owner.query('delete from organization where id = $1', [id]);
}
