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
    <header className="relative overflow-hidden border-b border-sidebar-border bg-sidebar text-sidebar-foreground">
      {!compact && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 right-0 w-3/5 bg-[radial-gradient(ellipse_at_top_right,var(--sidebar-accent),transparent_72%)]"
        />
      )}
      <div
        className={cn(
          'relative mx-auto w-full px-4 sm:px-8',
          compact
            ? 'flex max-w-5xl flex-col items-center gap-3 py-6 text-center'
            : 'max-w-[88rem] pt-5 pb-12 sm:pt-7 sm:pb-16',
        )}
      >
        {compact ? (
          brand && (
            <HotelLogo
              brand={brand}
              size="compact"
              className="size-14 rounded-none mix-blend-lighten"
            />
          )
        ) : (
          <div className="mb-6 flex min-h-12 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-sidebar-border pb-3 sm:mb-8">
            <div className="flex items-center gap-3">
              {brand && (
                <HotelLogo
                  brand={brand}
                  size="compact"
                  className="size-11 rounded-none mix-blend-lighten sm:size-14"
                />
              )}
              <span className="text-xs font-medium tracking-wider text-sidebar-muted uppercase">
                Reserva direta
              </span>
            </div>
            {tenantSlug && <HotelAreaLink tenantSlug={tenantSlug} />}
          </div>
        )}
        <div
          className={cn(
            !compact && 'grid items-end gap-x-12 gap-y-5 sm:grid-cols-[minmax(0,1fr)_auto]',
          )}
        >
          <div className="grid gap-3">
            <Title
              className={cn(
                'font-heading font-semibold tracking-tight text-balance',
                compact ? 'text-xl' : 'text-4xl leading-[1.05] sm:text-6xl',
              )}
              style={{ fontVariationSettings: '"SOFT" 50' }}
            >
              {name}
            </Title>
            {description && (
              <p className="max-w-xl text-base leading-relaxed text-pretty text-sidebar-foreground">
                {description}
              </p>
            )}
            {address && (
              <p
                className={cn(
                  'flex items-center gap-1.5 text-sm text-sidebar-muted',
                  compact && 'justify-center',
                )}
              >
                <MapPin aria-hidden="true" className="size-4 shrink-0" />
                {address}
              </p>
            )}
          </div>
          {tenantSlug && !compact && (
            <a
              href="#mapa-3d"
              className="inline-flex min-h-11 w-fit items-center gap-3 rounded-lg border border-sidebar-muted/65 px-3 text-sm font-medium hover:bg-sidebar-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sidebar-ring motion-safe:transition-colors"
            >
              Explorar apartamentos
              <ArrowDown aria-hidden="true" className="size-4" />
            </a>
          )}
        </div>
      </div>
    </header>
  );
}

export function HotelAreaLink({ tenantSlug }: { tenantSlug: string }) {
  return (
    <Link
      href={`/entrar/${tenantSlug}`}
      className="inline-flex min-h-11 items-center gap-2 rounded-lg px-3 text-sm font-medium text-sidebar-muted hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sidebar-ring motion-safe:transition-colors"
    >
      <KeyRound aria-hidden="true" className="size-4" />
      <span className="hidden sm:inline">Área do hotel</span>
      <span className="sm:hidden">Equipe</span>
    </Link>
  );
}
