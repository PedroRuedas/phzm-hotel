import { CalendarOff } from 'lucide-react';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { cache, Suspense } from 'react';

import { publicUrl } from '@/config/public-url';
import { getPublicBookingPage } from '@/modules/booking/public-search';
import { getPublicHotelView } from '@/modules/public-hotel/public-hotel';

import { BuildingMap3D } from './_components/building-map-3d';
import { normalizeGuestSelection } from './_lib/guest-options';
import { BookingFlow } from './booking-flow';
import { RESTRICTED_NOTICE } from './_lib/errors';
import { PublicHeader } from './public-header';

/** Memoizado por request: `generateMetadata` e a página consultam o banco uma vez. */
const loadPage = cache((slug: string) => getPublicBookingPage(slug));

export async function generateMetadata({
  params,
}: PageProps<'/reservar/[tenantSlug]'>): Promise<Metadata> {
  const { tenantSlug } = await params;
  const hotel = await loadPage(tenantSlug);
  if (!hotel) return { title: 'Página não encontrada' };
  const name = hotel.brand?.displayName ?? hotel.name;
  const title = `Reservar · ${name}`;
  const description = hotel.settings.publicDescription ?? `Reserve direto com ${name}.`;
  const url = publicUrl(`/reservar/${tenantSlug}`);
  return {
    title: { absolute: title },
    description,
    alternates: { canonical: url },
    openGraph: { title, description, url, type: 'website', locale: 'pt_BR' },
  };
}

/**
 * Página pública de reservas do hotel. Hotel inexistente, sem reserva pelo site ou sem chave
 * Pix dão o mesmo 404 (não diz quais hotéis existem). Datas e pessoas iniciais podem vir da
 * URL (`?de=&ate=&adultos=&criancas=`), para o botão "Reservar" colado no site do hotel.
 */
export default async function PublicBookingPage({
  params,
  searchParams,
}: PageProps<'/reservar/[tenantSlug]'>) {
  const { tenantSlug } = await params;
  const hotel = await loadPage(tenantSlug);
  if (!hotel) notFound();
  const query = await searchParams;
  const one = (key: string) => {
    const value = query[key];
    return typeof value === 'string' ? value : undefined;
  };
  const { settings } = hotel;
  const name = hotel.brand?.displayName ?? hotel.name;
  const initial = {
    checkIn: one('de'),
    checkOut: one('ate'),
    adults: one('adultos'),
    children: one('criancas'),
  };
  const { adults, children } = normalizeGuestSelection(initial);

  return (
    <>
      <PublicHeader
        tenantSlug={tenantSlug}
        name={name}
        brand={hotel.brand}
        description={settings.publicDescription}
        address={settings.addressLine}
      />
      <main className="mx-auto flex w-full max-w-[88rem] flex-1 flex-col gap-10 px-4 pb-28 sm:gap-14 sm:px-8 lg:pb-20">
        {hotel.bookable ? (
          <BookingFlow
            tenantSlug={tenantSlug}
            today={hotel.today}
            deposit={{ type: settings.depositType, value: settings.depositValue }}
            holdMinutes={settings.siteHoldMinutes}
            whatsappContact={settings.whatsappContact}
            paymentMode={hotel.paymentMode}
            initial={initial}
          >
            {/* A planta fica dentro do fluxo: "Escolher apartamento" põe a unidade no carrinho. */}
            <Suspense>
              <HotelModel
                tenantSlug={tenantSlug}
                checkIn={initial.checkIn}
                checkOut={initial.checkOut}
                guests={Number(adults) + Number(children)}
              />
            </Suspense>
          </BookingFlow>
        ) : (
          // Assinatura restrita: a vitrine fica no ar, sem busca nem reserva nova.
          <section
            role="status"
            className="mx-auto mt-6 flex w-full max-w-xl items-start gap-3 rounded-2xl border border-border/80 bg-card p-5 sm:p-7"
          >
            <CalendarOff aria-hidden="true" className="mt-0.5 size-6 shrink-0" />
            <p className="text-base font-medium">{RESTRICTED_NOTICE}</p>
          </section>
        )}
      </main>
    </>
  );
}

async function HotelModel({
  tenantSlug,
  checkIn,
  checkOut,
  guests,
}: {
  tenantSlug: string;
  checkIn: string | undefined;
  checkOut: string | undefined;
  guests: number;
}) {
  const view = await getPublicHotelView(tenantSlug, { checkIn, checkOut, guests });
  if (!view) return null;

  return (
    <BuildingMap3D
      key={tenantSlug}
      floors={view.floorPlan.floors}
      rooms={view.rooms}
      categories={view.categories}
      stay={view.stay}
    />
  );
}
