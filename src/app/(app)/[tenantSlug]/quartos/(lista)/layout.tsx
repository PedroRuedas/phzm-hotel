import { PagePermission } from '../../_lib/page-permission';

/** Permissão antes do `loading.tsx`, para o 403 sair como 403 (ver `PagePermission`). */
export default function RoomsLayout({ children, params }: LayoutProps<'/[tenantSlug]/quartos'>) {
  return (
    <PagePermission params={params} action="settings.manage">
      {children}
    </PagePermission>
  );
}
