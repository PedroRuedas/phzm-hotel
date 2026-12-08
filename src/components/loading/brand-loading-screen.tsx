import type { HotelBrand } from '@/brands/types';
import { HotelLogo } from '@/components/brand/hotel-logo';
import { cn } from '@/lib/utils';

/**
 * Tela de carregamento com a marca, para quando não dá para prever o layout (entrar → painel):
 * o fundo escuro da lateral, a logo do hotel (ou o monograma do Phzm) respirando devagar sobre
 * o halo do acento e uma barra indeterminada. Mesma linguagem do login do hotel.
 *
 * A respiração vai na própria logo: num invólucro, o `transform` isolaria o grupo e o
 * `mix-blend-lighten` deixaria de fundir o fundo preto da logo na lateral.
 * Com reduced-motion: logo e barra parados. Entra com atraso (`delay`) para não piscar,
 * com ou sem reduced-motion.
 */
export function BrandLoadingScreen({
  brand,
  label = 'Carregando…',
  overlay = false,
  delay = true,
}: {
  brand: HotelBrand | null;
  label?: string;
  /** `true`: cobre a tela por cima do que está aberto (o login, enquanto entra). */
  overlay?: boolean;
  delay?: boolean;
}) {
  const breathe = 'animate-breathe motion-reduce:animate-none';
  return (
    <div
      role="status"
      aria-live="polite"
      data-slot="brand-loading"
      className={cn(
        'flex flex-col items-center justify-center gap-10 overflow-hidden bg-sidebar px-6 text-sidebar-foreground',
        overlay ? 'fixed inset-0 z-50' : 'min-h-[100dvh]',
        // Atraso só de opacidade: vale também com reduced-motion (senão a tela piscaria).
        delay && 'animate-appear-late',
      )}
    >
      <span className="sr-only">{label}</span>
      <div aria-hidden="true" className="relative grid place-items-center">
        {/* Halo do acento da marca, como no login do hotel. */}
        <div className="pointer-events-none absolute size-[26rem] rounded-full bg-[radial-gradient(closest-side,var(--sidebar-primary),transparent)] opacity-[0.16]" />
        {brand ? (
          <HotelLogo
            brand={brand}
            size="compact"
            className={cn('relative rounded-none mix-blend-lighten', breathe)}
          />
        ) : (
          <span
            data-slot="brand-loading-mark"
            className={cn(
              'relative grid size-20 place-items-center rounded-2xl bg-sidebar-primary font-heading text-4xl leading-none font-semibold text-sidebar-primary-foreground',
              breathe,
            )}
            style={{ fontVariationSettings: '"SOFT" 100, "opsz" 72' }}
          >
            P
          </span>
        )}
      </div>
      <div aria-hidden="true" className="flex flex-col items-center gap-5">
        <p
          className="font-heading text-2xl font-semibold tracking-tight"
          style={{ fontVariationSettings: '"SOFT" 50' }}
        >
          {brand ? brand.displayName : 'Phzm Hotel'}
        </p>
        <div className="h-[3px] w-40 overflow-hidden rounded-full bg-sidebar-accent">
          <div className="animate-progress h-full w-2/5 rounded-full bg-sidebar-primary motion-reduce:w-full motion-reduce:animate-none motion-reduce:opacity-70" />
        </div>
        <p className="text-sm text-sidebar-muted">{label}</p>
      </div>
    </div>
  );
}
