import { forbidden } from 'next/navigation';

import { getTenantContext } from '@/server/tenant-context';

/**
 * Portão da aba (a Limpeza não tem Assinatura). Fica no layout, acima do `loading.tsx`, para o
 * 403 continuar 403 (ver `PagePermission`).
 */
export default async function SubscriptionLayout({
  children,
  params,
}: LayoutProps<'/[tenantSlug]/assinatura'>) {
  const { tenantSlug } = await params;
  const ctx = await getTenantContext(tenantSlug);
  if (ctx.role === 'housekeeping') forbidden();
  return children;
}
