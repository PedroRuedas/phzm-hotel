import { forbidden } from 'next/navigation';

import { type Action, can } from '@/server/auth/permissions';
import { getTenantContext } from '@/server/tenant-context';

/**
 * Portão de permissão de uma aba, para o `layout.tsx` dela. Fica no layout, e não só na
 * página, por causa do `loading.tsx`: o skeleton começa a resposta (HTTP 200) antes da
 * página rodar, e um `forbidden()` dali sairia como 200. No layout, acima do skeleton, o 403
 * continua 403. A página mantém a própria checagem (o layout não re-renderiza em toda
 * navegação). O contexto é memoizado por request: não custa outra consulta.
 */
export async function PagePermission({
  params,
  action,
  children,
}: {
  params: Promise<{ tenantSlug: string }>;
  action: Action;
  children: React.ReactNode;
}) {
  const { tenantSlug } = await params;
  const ctx = await getTenantContext(tenantSlug);
  if (!can(ctx.role, action)) forbidden();
  return children;
}
