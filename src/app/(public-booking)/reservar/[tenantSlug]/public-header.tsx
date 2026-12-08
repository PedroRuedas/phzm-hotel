import { ArrowDown, KeyRound, MapPin } from 'lucide-react';
import Link from 'next/link';

import type { HotelBrand } from '@/brands/types';
import { HotelLogo } from '@/components/brand/hotel-logo';
import { cn } from '@/lib/utils';

/**
 * Faixa escura do topo das páginas públicas: a logo do hotel (com marca) funde no fundo
 * pelo `lighten`, como no login do hotel; sem marca, só o nome em Fraunces. O nome é o
 * `h1` na página de reservas; na de pagamento o título da página é outro (`as="p"`).
 */
export function PublicHeader({
  tenantSlug,
  name,
  brand,
  description,
  address,
  as: Title = 'h1',
  compact = false,
}: {
  tenantSlug?: string;
  name: string;
  brand: HotelBrand | null;
  description?: string | null;
  address?: string | null;
  as?: 'h1' | 'p';
  compact?: boolean;
}) {
  return (
    <header className="relative overflow-hidden bg-sidebar text-sidebar-foreground">
      {/* Halo discreto do acento da marca, como no login do hotel. */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -top-40 left-1/2 size-[36rem] -translate-x-1/2 rounded-full bg-[radial-gradient(closest-side,var(--sidebar-primary),transparent)] opacity-[0.14]"
      />
      <div
        className={cn(
          'relative mx-auto flex w-full max-w-5xl flex-col items-center gap-4 px-4 text-center sm:px-8',
          compact ? 'py-6' : 'pt-8 pb-10 sm:pt-12 sm:pb-14',
        )}
      >
        {brand ? (
          <HotelLogo
            brand={brand}
            size={compact ? 'header' : 'compact'}
            className={cn('rounded-none mix-blend-lighten', compact && 'size-14')}
          />
        ) : null}
        <div className="flex flex-col items-center gap-3">
          {compact ? null : (
            <p className="text-xs font-medium tracking-[0.18em] text-sidebar-muted uppercase">
              Reserva direta
            </p>
          )}
          <Title
            className={cn(
              'font-heading font-semibold tracking-tight text-balance',
              compact ? 'text-xl' : 'text-4xl leading-[1.1] sm:text-5xl',
            )}
            style={{ fontVariationSettings: '"SOFT" 50' }}
          >
            {name}
          </Title>
          <span aria-hidden="true" className="h-px w-12 bg-sidebar-primary" />
        </div>
        {description ? (
          <p className="max-w-xl text-base leading-relaxed text-pretty text-sidebar-foreground/85">
            {description}
          </p>
        ) : null}
        {address ? (
          <p className="flex items-center gap-1.5 text-sm text-sidebar-muted">
            <MapPin aria-hidden="true" className="size-4 shrink-0" />
            {address}
          </p>
        ) : null}
        {tenantSlug ? (
          <div className="flex flex-wrap justify-center gap-2">
            <a
              href="#mapa-3d"
              className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-sidebar-border px-3 text-sm font-medium hover:bg-sidebar-accent"
            >
              Explorar a maquete 3D
              <ArrowDown aria-hidden="true" className="size-4" />
            </a>
            <HotelAreaLink tenantSlug={tenantSlug} />
          </div>
        ) : null}
      </div>
    </header>
  );
}

export function HotelAreaLink({ tenantSlug }: { tenantSlug: string }) {
  return (
    <Link
      href={`/entrar/${tenantSlug}`}
      className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-sidebar-border px-3 text-sm font-medium hover:bg-sidebar-accent"
    >
      <KeyRound aria-hidden="true" className="size-4" />
      <span className="hidden sm:inline">Área do hotel</span>
      <span className="sm:hidden">Equipe</span>
    </Link>
  );
}
