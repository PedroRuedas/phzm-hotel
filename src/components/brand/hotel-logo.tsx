import Image from 'next/image';

import type { HotelBrand } from '@/brands/types';
import { cn } from '@/lib/utils';

/**
 * Lado da logo em px: destaque no login do hotel, grande na lateral, média no topo do login
 * no celular e pequena no cabeçalho do celular.
 */
const SIZES = { hero: 208, sidebar: 112, compact: 120, header: 36 } as const;

/**
 * Logo do hotel com marca. Só usa `brand.logo` (src, alt e proporção), por isso serve
 * também fora do shell, como na página de login do hotel.
 */
export function HotelLogo({
  brand,
  size,
  className,
}: {
  brand: HotelBrand;
  size: keyof typeof SIZES;
  className?: string;
}) {
  const width = SIZES[size];
  const height = Math.round((width * brand.logo.height) / brand.logo.width);
  return (
    <Image
      src={brand.logo.src}
      alt={brand.logo.alt}
      width={width}
      height={height}
      // Pequena e sempre acima da dobra: sem lazy, para não piscar ao abrir a tela.
      loading="eager"
      className={cn(
        'shrink-0 object-contain',
        size === 'header' ? 'rounded-md' : 'rounded-lg',
        className,
      )}
    />
  );
}
