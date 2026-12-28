'use client';

import { usePathname } from 'next/navigation';

import { HotelAreaLink } from './public-header';

export function PublicBookingFooter({ tenantSlug }: { tenantSlug: string }) {
  const pathname = usePathname();
  // O widget pode estar em um iframe externo. Não expõe navegação client-side
  // para outras páginas, que precisam receber seus próprios headers de segurança.
  if (pathname.replace(/\/$/, '').endsWith('/widget')) return null;

  return (
    <footer className="border-t border-sidebar-border bg-sidebar px-4 py-5 text-sm text-sidebar-foreground">
      <div className="mx-auto flex w-full max-w-5xl flex-wrap items-center justify-between gap-3 sm:px-4">
        <p>
          Reservas por <span className="font-heading font-semibold">Phzm Hotel</span>
        </p>
        <HotelAreaLink tenantSlug={tenantSlug} />
      </div>
    </footer>
  );
}
