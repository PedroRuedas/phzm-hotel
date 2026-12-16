import { PagePermission } from '../_lib/page-permission';

/** Permissão antes do `loading.tsx`, para o 403 sair como 403 (ver `PagePermission`). */
export default function GovernancaLayout({
  children,
  params,
}: LayoutProps<'/[tenantSlug]/governanca'>) {
  return (
    <PagePermission params={params} action="housekeeping.update">
      {children}
    </PagePermission>
  );
}
