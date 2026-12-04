import type pg from 'pg';

import { BRANDS } from '@/brands/registry';

/** Client owner (BYPASSRLS/dono das tabelas): só precisa de `query`. */
export type OwnerDb = Pick<pg.Client, 'query'>;

export class UnknownBrandError extends Error {
  constructor(brandKey: string) {
    super(`Marca desconhecida: ${brandKey}. Disponíveis: ${Object.keys(BRANDS).join(', ')}.`);
    this.name = 'UnknownBrandError';
  }
}

export class TenantNotFoundError extends Error {
  constructor(slug: string) {
    super(`Hotel não encontrado: ${slug}.`);
    this.name = 'TenantNotFoundError';
  }
}

/**
 * Único escritor de `tenant.brand_key` (nenhuma action ou rota escreve). Recebe o client owner,
 * valida a chave contra o registro e grava o audit `tenant.brand_changed` com ator nulo
 * (sistema), tudo na mesma transação. `brandKey: null` volta ao tema padrão.
 */
export async function setTenantBrand(
  ownerDb: OwnerDb,
  input: { tenantSlug: string; brandKey: string | null },
): Promise<{ previous: string | null; current: string | null }> {
  const { tenantSlug, brandKey } = input;
  if (brandKey !== null && !Object.hasOwn(BRANDS, brandKey)) throw new UnknownBrandError(brandKey);

  await ownerDb.query('begin');
  try {
    const found = await ownerDb.query<{ id: string }>(
      'select id from organization where slug = $1',
      [tenantSlug],
    );
    const tenantId = found.rows[0]?.id;
    if (!tenantId) throw new TenantNotFoundError(tenantSlug);

    // `tenant` e `audit_log` têm RLS forçado: o contexto vale só nesta transação.
    await ownerDb.query(`select set_config('app.tenant_id', $1, true)`, [tenantId]);
    const current = await ownerDb.query<{ brand_key: string | null }>(
      'select brand_key from tenant where id = $1 for update',
      [tenantId],
    );
    if (current.rows.length === 0) throw new TenantNotFoundError(tenantSlug);
    const previous = current.rows[0]!.brand_key;

    await ownerDb.query('update tenant set brand_key = $2 where id = $1', [tenantId, brandKey]);
    await ownerDb.query(
      `insert into audit_log (id, tenant_id, actor_user_id, action, entity, entity_id, metadata, created_at)
       values (gen_random_uuid(), $1::uuid, null, 'tenant.brand_changed', 'tenant', $1::text, $2::jsonb, now())`,
      [tenantId, JSON.stringify({ previous, current: brandKey })],
    );
    await ownerDb.query('commit');
    return { previous, current: brandKey };
  } catch (error) {
    await ownerDb.query('rollback');
    throw error;
  }
}
