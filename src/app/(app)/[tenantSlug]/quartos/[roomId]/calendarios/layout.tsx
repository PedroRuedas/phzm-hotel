import { PagePermission } from '../../../_lib/page-permission';

/**
 * A Recepção vê os calendários do quarto (`reservations.write`); mudar é do dono e do
 * gerente (as actions e o serviço conferem). Portão no layout, acima do `loading.tsx`.
 */
export default function RoomCalendarsLayout({
  children,
  params,
}: LayoutProps<'/[tenantSlug]/quartos/[roomId]/calendarios'>) {
  return (
    <PagePermission params={params} action="reservations.write">
      {children}
    </PagePermission>
  );
}
