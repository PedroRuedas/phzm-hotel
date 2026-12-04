import { hotelLider } from './hotel-lider/brand';
import type { HotelBrand, ThemeTokens } from './types';

/** Marcas por hotel. Sem marca (`null`), vale o tema padrão de globals.css. */
export const BRANDS: Readonly<Record<string, HotelBrand>> = Object.freeze({
  [hotelLider.key]: hotelLider,
});

export function getBrand(key: string | null | undefined): HotelBrand | null {
  if (key == null) return null;
  const brand = Object.hasOwn(BRANDS, key) ? BRANDS[key] : undefined;
  if (!brand) {
    console.warn(`[brands] brand_key desconhecida: "${key}". Usando o tema padrão.`);
    return null;
  }
  return brand;
}

function block(selector: string, tokens: ThemeTokens): string {
  const decls = Object.entries(tokens)
    .map(([token, value]) => `--${token}:${value};`)
    .join('');
  return decls ? `${selector}{${decls}}` : '';
}

/**
 * CSS da marca em `:root`, para cobrir também os portais (sheet, popover, toast).
 * `:root:not(.dark)` e `:root.dark` vencem `:root` e `.dark` de globals.css em especificidade.
 */
export function brandStyleSheet(brand: HotelBrand): string {
  return block(':root:not(.dark)', brand.light) + block(':root.dark', brand.dark);
}
