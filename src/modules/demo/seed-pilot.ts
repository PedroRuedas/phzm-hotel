import { type OwnerDb, setTenantBrand } from '@/modules/tenants/brand';
import { getPublicBrand } from '@/modules/tenants/public-brand';

import { type SeedDemoOptions, type SeedDemoResult, seedDemo } from './seed-demo';

export const PILOT = {
  slug: 'hotel-lider',
  email: 'lider@phzm.local',
  hotelName: 'Hotel Líder',
  // A tela Hoje saúda pelo primeiro nome: "Bom te ver por aqui, Equipe."
  ownerName: 'Equipe Hotel Líder',
  brandKey: 'hotel-lider',
} as const;

export interface SeedPilotOptions extends SeedDemoOptions {
  slug: string;
  email: string;
  hotelName: string;
  brandKey: string;
}

/**
 * Hotel piloto: os mesmos quartos, tarifas e reservas do demo, com nome próprio e a marca
 * aplicada pelo único escritor (`setTenantBrand`, conexão owner). Idempotente: o hotel só nasce
 * uma vez e a marca só é gravada (com audit) quando ainda não é a pedida.
 */
export async function seedPilot(
  ownerDb: OwnerDb,
  options: SeedPilotOptions,
): Promise<SeedDemoResult & { brandChanged: boolean }> {
  const { brandKey, ...demo } = options;
  const result = await seedDemo(demo);
  const current = await getPublicBrand(result.slug);
  if (current?.brand.key === brandKey) return { ...result, brandChanged: false };
  await setTenantBrand(ownerDb, { tenantSlug: result.slug, brandKey });
  return { ...result, brandChanged: true };
}
