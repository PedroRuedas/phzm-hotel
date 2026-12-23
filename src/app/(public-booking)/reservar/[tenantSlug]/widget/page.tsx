import { notFound } from 'next/navigation';

import { HotelLogo } from '@/components/brand/hotel-logo';
import { getPublicBookingPage } from '@/modules/booking/public-search';

import { RESTRICTED_NOTICE } from '../_lib/errors';
import { WidgetForm } from './widget-form';

export default async function WidgetPage({
  params,
}: Pick<PageProps<'/reservar/[tenantSlug]/widget'>, 'params'>) {
  const { tenantSlug } = await params;
  const hotel = await getPublicBookingPage(tenantSlug);
  if (!hotel) notFound();
  const name = hotel.brand?.displayName ?? hotel.name;

  return (
    <main className="mx-auto flex w-full max-w-lg flex-1 flex-col gap-4 p-4 sm:p-5">
      <header className="flex items-center gap-3">
        {hotel.brand ? (
          <HotelLogo brand={hotel.brand} size="header" className="size-12 shrink-0" />
        ) : null}
        <h1 className="min-w-0 font-heading text-xl font-semibold wrap-break-word">{name}</h1>
      </header>
      {hotel.bookable ? (
        <WidgetForm tenantSlug={tenantSlug} today={hotel.today} />
      ) : (
        <p role="status" className="rounded-xl border border-border bg-card p-4 text-sm">
          {RESTRICTED_NOTICE}
        </p>
      )}
    </main>
  );
}
