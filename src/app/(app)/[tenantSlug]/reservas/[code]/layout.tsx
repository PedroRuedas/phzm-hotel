import { headers } from 'next/headers';
import { forbidden, notFound } from 'next/navigation';

import { reservationExists } from '@/modules/reservations/folio';
import { can } from '@/server/auth/permissions';
import { getTenantContext } from '@/server/tenant-context';

/**
 * Código inexistente ou de outro hotel dá 404 aqui, acima do `loading.tsx` da ficha: depois
 * que o skeleton começou a resposta, o `notFound()` da página sairia como HTTP 200.
 * A permissão vem antes (os layouts rodam em paralelo: não dá para contar com o de
 * `reservas`), e sem ela o código nem é consultado. A página mantém as próprias checagens.
 */
export default async function FolioLayout({
  children,
  params,
}: LayoutProps<'/[tenantSlug]/reservas/[code]'>) {
  const { tenantSlug, code } = await params;
  const ctx = await getTenantContext(tenantSlug);
  if (!can(ctx.role, 'frontdesk.operate')) forbidden();
  if (!(await reservationExists(await headers(), tenantSlug, code))) notFound();
  return children;
}
