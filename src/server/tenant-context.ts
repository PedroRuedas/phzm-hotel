import { headers } from 'next/headers';
import { cache } from 'react';

import type { TenantStatus } from '@/generated/prisma/enums';
import { guardPage } from '@/server/auth/page-guard';
import type { Role } from '@/server/auth/permissions';
import { listMyTenants, requireMembership } from '@/server/auth/session';
import { db } from '@/server/db/client';
import { withTenant } from '@/server/db/tenant';

export interface TenantContext {
  userId: string;
  userName: string;
  tenantId: string;
  role: Role;
  tenant: { slug: string; name: string; status: TenantStatus; trialEndsAt: Date };
  hotels: Array<{ slug: string; name: string }>;
}

/**
 * Contexto do hotel para o shell e as páginas de `/[tenantSlug]`. Memoizado por
 * request (layout, página e metadata chamam com o mesmo slug e batem no banco uma vez).
 */
export const getTenantContext = cache(async (slug: string): Promise<TenantContext> => {
  const requestHeaders = await headers();
  return guardPage(`/${slug}`, async () => {
    const { userId, tenantId, role } = await requireMembership(requestHeaders, slug);
    const [tenant, hotels, user] = await Promise.all([
      withTenant(tenantId, (tx) =>
        tx.tenant.findUnique({
          where: { id: tenantId },
          select: { slug: true, name: true, status: true, trialEndsAt: true },
        }),
      ),
      listMyTenants(userId),
      db.user.findUnique({ where: { id: userId }, select: { name: true } }),
    ]);
    if (!tenant)
      throw new Error(`Tenant ${tenantId} sem registro em tenant (cadastro incompleto).`);
    return {
      userId,
      userName: user?.name ?? '',
      tenantId,
      role,
      tenant,
      hotels: hotels.map((h) => ({ slug: h.slug, name: h.name })),
    };
  });
});
