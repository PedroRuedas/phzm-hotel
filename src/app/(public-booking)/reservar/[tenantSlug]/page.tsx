import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { cache } from 'react';

import { getPublicBookingPage } from '@/modules/booking/public-search';

import { BookingFlow } from './booking-flow';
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
  return {
    title: { absolute: `Reservar · ${name}` },
    description: hotel.settings.publicDescription ?? `Reserve direto com ${name}.`,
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

  return (
    <>
      <PublicHeader
        name={name}
        brand={hotel.brand}
        description={settings.publicDescription}
        address={settings.addressLine}
      />
      <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col px-4 pb-28 sm:px-8 lg:pb-16">
        <BookingFlow
          tenantSlug={tenantSlug}
          today={hotel.today}
          deposit={{ type: settings.depositType, value: settings.depositValue }}
          holdMinutes={settings.siteHoldMinutes}
          whatsappContact={settings.whatsappContact}
          initial={{
            checkIn: one('de'),
            checkOut: one('ate'),
            adults: one('adultos'),
            children: one('criancas'),
          }}
        />
      </main>
    </>
  );
}
