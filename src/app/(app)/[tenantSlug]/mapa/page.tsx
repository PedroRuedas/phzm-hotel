import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { forbidden } from 'next/navigation';

import { redirectIfTermsPending } from '@/app/(app)/[tenantSlug]/_lib/terms-gate';
import { getHotelFloorPlan } from '@/brands/floor-plan-registry';
import { getMapView } from '@/modules/reservations/map-view';
import { can } from '@/server/auth/permissions';
import { getTenantContext, hotelDisplayName } from '@/server/tenant-context';

import { parseMapQuery } from './_lib/query';
import { MapBoard } from './map-board';
import { MapHeader } from './map-header';

export async function generateMetadata({
  params,
}: PageProps<'/[tenantSlug]/mapa'>): Promise<Metadata> {
  const { tenantSlug } = await params;
  const ctx = await getTenantContext(tenantSlug);
  return { title: `Mapa · ${hotelDisplayName(ctx)}` };
}

export default async function MapPage({ params, searchParams }: PageProps<'/[tenantSlug]/mapa'>) {
  const { tenantSlug } = await params;
  const ctx = await getTenantContext(tenantSlug);
  await redirectIfTermsPending(ctx);
  if (!can(ctx.role, 'frontdesk.operate')) forbidden();

  const query = parseMapQuery(await searchParams);
  const view = await getMapView(await headers(), tenantSlug, query);

  return (
    <div className="flex flex-col gap-8">
      <MapHeader
        tenantSlug={tenantSlug}
        hotelName={ctx.tenant.name}
        from={view.from}
        today={view.today}
        days={query.days}
      />
      {view.rooms.length === 0 ? (
        <section className="flex flex-col gap-2 rounded-2xl border border-dashed border-input/60 px-5 py-8 sm:px-8">
          <h2 className="text-2xl font-semibold tracking-tight">Nenhum quarto no mapa ainda</h2>
          <p className="max-w-xl text-base leading-relaxed text-muted-foreground">
            O mapa mostra os quartos ativos dia a dia. Cadastre os quartos em Quartos e eles
            aparecem aqui.
          </p>
        </section>
      ) : (
        <MapBoard
          tenantSlug={tenantSlug}
          view={view}
          floorPlan={getHotelFloorPlan(ctx.tenant.brandKey ?? tenantSlug) ?? null}
          canWrite={can(ctx.role, 'reservations.write')}
        />
      )}
    </div>
  );
}
