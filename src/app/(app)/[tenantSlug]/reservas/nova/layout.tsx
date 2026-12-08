import { PagePermission } from '../../_lib/page-permission';

/** Permissão antes do `loading.tsx`, para o 403 sair como 403 (ver `PagePermission`). */
export default function NewReservationLayout({
  children,
  params,
}: LayoutProps<'/[tenantSlug]/reservas/nova'>) {
  return (
    <PagePermission params={params} action="reservations.write">
      {children}
    </PagePermission>
  );
}
