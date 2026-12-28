import { headers } from 'next/headers';
import { cache } from 'react';

import { getBrand } from '@/brands/registry';
import type { HotelBrand } from '@/brands/types';
import type { TenantStatus } from '@/generated/prisma/enums';
import { hasCardOnFile } from '@/modules/billing/card-rules';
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
  tenant: {
    brandKey: string | null;
    slug: string;
    name: string;
    status: TenantStatus;
    trialEndsAt: Date;
    /** Fim do período pago; nulo enquanto nunca pagou. */
    currentPeriodEnd: Date | null;
    /** Cartão `AUTHORIZED` ou `PAUSED` (`hasCardOnFile`): a faixa de atraso fala do cartão. */
    hasCard: boolean;
    timezone: string;
  };
  hotels: Array<{ slug: string; name: string }>;
  /** Marca do hotel; null (sem marca ou chave desconhecida) usa o tema do Phzm. */
  brand: HotelBrand | null;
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
      withTenant(tenantId, async (tx) => {
        const row = await tx.tenant.findUnique({
          where: { id: tenantId },
          select: {
            slug: true,
            name: true,
            status: true,
            trialEndsAt: true,
            timezone: true,
            brandKey: true,
          },
        });
        const subscription = await tx.subscription.findUnique({
          where: { tenantId },
          select: { currentPeriodEnd: true, cardPreapproval: { select: { status: true } } },
        });
        return row
          ? {
              ...row,
              currentPeriodEnd: subscription?.currentPeriodEnd ?? null,
              hasCard: hasCardOnFile(subscription?.cardPreapproval?.status),
            }
          : null;
      }),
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
      brand: getBrand(tenant.brandKey),
    };
  });
});

/** Nome do hotel nos títulos da aba: o `displayName` da marca, se houver; senão, o do hotel. */
export function hotelDisplayName(ctx: Pick<TenantContext, 'brand' | 'tenant'>): string {
  return ctx.brand?.displayName ?? ctx.tenant.name;
}
