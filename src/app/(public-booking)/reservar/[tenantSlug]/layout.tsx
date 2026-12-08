import type { Metadata } from 'next';

import { brandStyleSheet } from '@/brands/registry';
import { getPublicBrand } from '@/modules/tenants/public-brand';

import { HotelAreaLink } from './public-header';

/** Com marca, o favicon da página pública é o ícone do hotel. */
export async function generateMetadata({
  params,
}: LayoutProps<'/reservar/[tenantSlug]'>): Promise<Metadata> {
  const { tenantSlug } = await params;
  const hotel = await getPublicBrand(tenantSlug);
  return hotel ? { icons: { icon: hotel.brand.icon } } : {};
}

/**
 * Páginas do hóspede (`/reservar/<slug>` e a da reserva): tela cheia no celular, com a
 * marca do hotel quando existe (o mesmo `<style>` da área do hotel e do login) e o tema do
 * Phzm quando não. O rodapé discreto diz de quem é o sistema.
 */
export default async function PublicBookingLayout({
  children,
  params,
}: LayoutProps<'/reservar/[tenantSlug]'>) {
  const { tenantSlug } = await params;
  const hotel = await getPublicBrand(tenantSlug);

  return (
    <div className="flex min-h-[100dvh] flex-col">
      {/* Sem `precedence`: desmonta com a página, e o resto do app volta ao tema do Phzm. */}
      {hotel ? <style>{brandStyleSheet(hotel.brand)}</style> : null}
      <div className="flex flex-1 flex-col">{children}</div>
      <footer className="border-t border-sidebar-border bg-sidebar px-4 py-5 text-sm text-sidebar-foreground">
        <div className="mx-auto flex w-full max-w-5xl flex-wrap items-center justify-between gap-3 sm:px-4">
          <p>
            Reservas por <span className="font-heading font-semibold">Phzm Hotel</span>
          </p>
          <HotelAreaLink tenantSlug={tenantSlug} />
        </div>
      </footer>
    </div>
  );
}
