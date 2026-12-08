import { ArrowDown, Building2 } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';

import { brandStyleSheet, getBrand } from '@/brands/registry';
import { publicUrl } from '@/config/public-url';
import { getPublicHotelIdentity, getPublicHotelView } from '@/modules/public-hotel/public-hotel';

import { BuildingMap3D } from './_components/building-map-3d';
import { HotelPublicHeader } from './_components/hotel-public-header';
import { RateCards } from './_components/rate-cards';
import { StaySearchBar } from './_components/stay-search-bar';

export async function generateMetadata({ params }: PageProps<'/[tenantSlug]'>): Promise<Metadata> {
  const { tenantSlug } = await params;
  const tenant = await getPublicHotelIdentity(tenantSlug);
  if (!tenant) return {};
  const brand = getBrand(tenant.brandKey);
  const url = publicUrl(`/${tenant.slug}`);
  const title = `${tenant.name} · Quartos e tarifas`;
  const description = `Consulte as diárias e explore os quartos de ${tenant.name} no mapa 3D.`;
  return {
    title: { absolute: title },
    description,
    alternates: { canonical: url },
    openGraph: { title, description, url, type: 'website', locale: 'pt_BR' },
    ...(brand && { icons: { icon: brand.icon } }),
  };
}

export default async function PublicHotelPage({
  params,
  searchParams,
}: PageProps<'/[tenantSlug]'>) {
  const [{ tenantSlug }, query] = await Promise.all([params, searchParams]);
  const single = (value: string | string[] | undefined) =>
    typeof value === 'string' ? value : undefined;
  const hotel = await getPublicHotelView(tenantSlug, {
    checkIn: single(query.checkin),
    checkOut: single(query.checkout),
    guests: Number(single(query.hospedes)),
  });
  if (!hotel) notFound();
  const { tenant, stay, floorPlan, categories, rooms } = hotel;
  const brand = getBrand(tenant.brandKey);

  return (
    <div id="inicio" className="min-h-dvh bg-background">
      {brand && <style>{brandStyleSheet(brand)}</style>}
      <HotelPublicHeader name={tenant.name} slug={tenant.slug} brand={brand} />
      <main>
        <section className="bg-sidebar text-sidebar-foreground">
          <div className="mx-auto grid max-w-7xl gap-6 px-4 pt-10 pb-19 sm:px-8 sm:pt-15 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-end">
            <div className="grid gap-3">
              <h1 className="font-heading text-4xl leading-[0.98] font-semibold tracking-tight text-balance sm:text-6xl lg:text-7xl">
                {tenant.name}
              </h1>
              <p className="max-w-lg text-base text-sidebar-muted sm:text-lg">
                Compare as diárias e explore os apartamentos disponíveis para sua estadia.
              </p>
            </div>
            <a
              href="#mapa-3d"
              className="hidden min-h-11 items-center gap-2 rounded-lg border border-sidebar-border px-4 text-sm font-medium hover:bg-sidebar-accent lg:inline-flex"
            >
              Explorar o mapa <ArrowDown aria-hidden="true" className="size-4" />
            </a>
          </div>
        </section>
        <div className="relative mx-auto -mt-10 grid max-w-7xl gap-11 px-4 pb-14 sm:gap-14 sm:px-8">
          <StaySearchBar
            stay={stay}
            slug={tenant.slug}
            availableCount={categories.reduce((sum, category) => sum + category.availableCount, 0)}
          />
          <RateCards categories={categories} stay={stay} />
          <BuildingMap3D
            key={tenant.slug}
            floors={floorPlan.floors}
            rooms={rooms}
            categories={categories}
            stay={stay}
          />
        </div>
      </main>
      <footer className="border-t border-sidebar-border bg-sidebar text-sidebar-foreground">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-x-8 gap-y-3 px-4 py-7 sm:px-8">
          <p className="flex items-center gap-2 font-semibold">
            <Building2 aria-hidden="true" className="size-5" /> {tenant.name}
          </p>
          <Link
            href={`/entrar/${tenant.slug}`}
            className="rounded-sm py-2 text-sm underline-offset-4 hover:underline"
          >
            Acesso administrativo do hotel
          </Link>
          <p className="text-sm text-sidebar-muted">por Phzm Hotel</p>
        </div>
      </footer>
    </div>
  );
}
