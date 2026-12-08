import { KeyRound } from 'lucide-react';
import Link from 'next/link';

import type { HotelBrand } from '@/brands/types';
import { HotelLogo } from '@/components/brand/hotel-logo';
import { Button } from '@/components/ui/button';

export function HotelPublicHeader({
  name,
  slug,
  brand,
}: {
  name: string;
  slug: string;
  brand: HotelBrand | null;
}) {
  return (
    <header className="sticky top-0 z-20 border-b border-sidebar-border bg-sidebar text-sidebar-foreground">
      <div className="mx-auto flex min-h-17 max-w-7xl items-center justify-between gap-3 px-4 sm:px-8">
        <a href="#inicio" className="flex min-w-0 items-center gap-3 rounded-md">
          {brand && <HotelLogo brand={brand} size="header" className="mix-blend-lighten" />}
          <span className="truncate font-heading text-xl font-semibold">{name}</span>
        </a>
        <nav aria-label="Navegação da vitrine" className="flex shrink-0 items-center gap-6">
          <a href="#tarifas" className="hidden py-3 text-sm hover:underline md:inline-block">
            Tarifas
          </a>
          <a href="#mapa-3d" className="hidden py-3 text-sm hover:underline md:inline-block">
            Mapa 3D
          </a>
          <Button
            asChild
            variant="outline"
            className="h-11 border-sidebar-border bg-transparent text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground dark:border-sidebar-border dark:bg-transparent"
          >
            <Link href={`/entrar/${slug}`}>
              <KeyRound aria-hidden="true" />
              <span className="hidden sm:inline">Área do hotel</span>
              <span className="sm:hidden">Equipe</span>
            </Link>
          </Button>
        </nav>
      </div>
    </header>
  );
}
