import { type OwnerDb, setTenantBrand } from '@/modules/tenants/brand';
import { getPublicBrand } from '@/modules/tenants/public-brand';
import { registerHotel } from '@/modules/tenants/register-hotel';

import { type SeedDemoOptions, type SeedDemoResult, seedDemo } from './seed-demo';
import { seedLiderInventory } from './seed-lider-inventory';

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

export class PilotSlugTakenError extends Error {
  constructor(slug: string, email: string) {
    super(
      `O hotel "${slug}" já existe e pertence a outro dono (não a ${email}). ` +
        'Nada foi alterado: a marca não foi aplicada.',
    );
    this.name = 'PilotSlugTakenError';
  }
}

async function findPilotOwner(ownerDb: OwnerDb, slug: string, email: string) {
  const { rows } = await ownerDb.query<{ tenantId: string; userId: string | null }>(
    `select o.id as "tenantId",
            (select u.id from member m join "user" u on u.id = m.user_id
             where m.organization_id = o.id and m.role = 'owner' and lower(u.email) = lower($2)
             limit 1) as "userId"
     from organization o where o.slug = $1`,
    [slug, email],
  );
  const existing = rows[0];
  if (existing && !existing.userId) throw new PilotSlugTakenError(slug, email);
  return existing;
}

/** O slug canônico recebe a planta do Líder. Pilotos com outros slugs usam o inventário demo. */
export async function seedPilot(
  ownerDb: OwnerDb,
  options: SeedPilotOptions,
): Promise<SeedDemoResult & { brandChanged: boolean }> {
  const { brandKey, ...demo } = options;
  const existing = await findPilotOwner(ownerDb, demo.slug, demo.email);
  let result: SeedDemoResult;
  if (demo.slug === PILOT.slug) {
    const hotel =
      existing ??
      (await registerHotel({
        slug: demo.slug,
        email: demo.email,
        password: demo.password,
        hotelName: demo.hotelName,
        ownerName: demo.ownerName ?? PILOT.ownerName,
      }));
    const seeded = await seedLiderInventory(hotel.tenantId, hotel.userId!, demo.now ?? new Date());
    if (seeded) demo.log?.('Inventário do Hotel Líder preparado com 48 apartamentos.');
    result = { created: !existing, slug: demo.slug, email: demo.email };
  } else {
    result = await seedDemo(demo);
  }
  const current = await getPublicBrand(result.slug);
  if (current?.brand.key === brandKey) return { ...result, brandChanged: false };
  await setTenantBrand(ownerDb, { tenantSlug: result.slug, brandKey });
  return { ...result, brandChanged: true };
}
