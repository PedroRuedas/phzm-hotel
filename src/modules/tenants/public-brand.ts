import { cache } from 'react';

import { getBrand } from '@/brands/registry';
import type { HotelBrand } from '@/brands/types';
import { db } from '@/server/db/client';
import { withTenant } from '@/server/db/tenant';

import { isSlugFormat } from './slug';

export interface PublicBrand {
  tenantName: string;
  brand: HotelBrand;
}

/**
 * Marca do hotel para a página pública `/entrar/<slug>`, sem sessão. Revela só o nome e a marca,
 * e só de hotel com marca: slug fora do formato, inexistente, sem marca ou com chave
 * desconhecida dão o mesmo `null` (não serve para descobrir quais hotéis existem).
 *
 * Usa o papel da aplicação, não o owner: o slug vira id pela função SECURITY DEFINER
 * `tenant_id_by_slug` (a mesma de `requireMembership`) e o RLS de `tenant` limita a leitura
 * àquele hotel. O web não precisa de DATABASE_URL_OWNER para isso.
 *
 * Memoizado por request (`cache`): `generateMetadata` e a página consultam o banco uma vez.
 */
export const getPublicBrand = cache(async function getPublicBrand(
  tenantSlug: string,
): Promise<PublicBrand | null> {
  if (!isSlugFormat(tenantSlug)) return null;

  const rows = await db.$queryRaw<
    { id: string | null }[]
  >`select public.tenant_id_by_slug(${tenantSlug}) as id`;
  const tenantId = rows[0]?.id;
  if (!tenantId) return null;

  const tenant = await withTenant(tenantId, (tx) =>
    tx.tenant.findUnique({ where: { id: tenantId }, select: { name: true, brandKey: true } }),
  );
  if (!tenant?.brandKey) return null;
  const brand = getBrand(tenant.brandKey);
  return brand ? { tenantName: tenant.name, brand } : null;
});
