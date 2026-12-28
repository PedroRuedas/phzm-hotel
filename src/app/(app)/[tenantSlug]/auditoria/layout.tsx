import { PagePermission } from '../_lib/page-permission';

/** A permissão fica acima do skeleton, para preservar a resposta HTTP 403. */
export default function AuditoriaLayout({
  children,
  params,
}: LayoutProps<'/[tenantSlug]/auditoria'>) {
  return (
    <PagePermission params={params} action="settings.manage">
      {children}
    </PagePermission>
  );
}
