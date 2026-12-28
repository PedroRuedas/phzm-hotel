import { ChevronLeft } from 'lucide-react';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';
import { forbidden } from 'next/navigation';

import { redirectIfTermsPending } from '@/app/(app)/[tenantSlug]/_lib/terms-gate';
import { Button } from '@/components/ui/button';
import { getDeskFormOptions } from '@/modules/reservations/desk-form';
import { can } from '@/server/auth/permissions';
import { getTenantContext, hotelDisplayName } from '@/server/tenant-context';

import { parseNewReservationQuery } from './_lib/prefill';
import { NewReservationForm } from './new-reservation-form';

export async function generateMetadata({
  params,
}: PageProps<'/[tenantSlug]/reservas/nova'>): Promise<Metadata> {
  const { tenantSlug } = await params;
  const ctx = await getTenantContext(tenantSlug);
  return { title: `Nova reserva · ${hotelDisplayName(ctx)}` };
}

export default async function NewReservationPage({
  params,
  searchParams,
}: PageProps<'/[tenantSlug]/reservas/nova'>) {
  const { tenantSlug } = await params;
  const ctx = await getTenantContext(tenantSlug);
  await redirectIfTermsPending(ctx);
  if (!can(ctx.role, 'reservations.write')) forbidden();
  const options = await getDeskFormOptions(await headers(), tenantSlug);
  const prefill = parseNewReservationQuery(await searchParams, {
    today: options.today,
    rooms: options.roomTypes.flatMap((t) => t.rooms.map((r) => ({ id: r.id, roomTypeId: t.id }))),
  });

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-4">
        <Button asChild variant="ghost" className="-ml-3 w-fit px-3">
          <Link href={`/${tenantSlug}/mapa`}>
            <ChevronLeft aria-hidden="true" />
            Mapa
          </Link>
        </Button>
        <div className="flex flex-col gap-1.5">
          <h1 className="text-4xl font-semibold tracking-tight sm:text-5xl">Nova reserva</h1>
          <p className="text-base text-muted-foreground">
            Reserva de balcão: nasce confirmada, ou aguardando o sinal, e o quarto sai da venda na
            hora.
          </p>
        </div>
      </header>
      {options.roomTypes.length === 0 ? (
        <section className="flex flex-col gap-3 rounded-2xl border border-dashed border-input/60 px-5 py-8 sm:px-8">
          <h2 className="text-2xl font-semibold tracking-tight">Ainda não há o que reservar</h2>
          <p className="max-w-xl text-base leading-relaxed text-muted-foreground">
            Para vender uma estadia, o hotel precisa de ao menos um quarto ativo e um plano de
            tarifa ativo no mesmo tipo de quarto.
          </p>
          {can(ctx.role, 'settings.manage') ? (
            <Button asChild variant="outline" className="w-fit">
              <Link href={`/${tenantSlug}/quartos`}>Cadastrar quartos</Link>
            </Button>
          ) : null}
        </section>
      ) : (
        <NewReservationForm
          tenantSlug={tenantSlug}
          roomTypes={options.roomTypes}
          prefill={prefill}
          deskHoldHours={options.deskHoldHours}
        />
      )}
    </div>
  );
}
