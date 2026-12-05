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

export class PilotSlugTakenError extends Error {
  constructor(slug: string, email: string) {
    super(
      `O hotel "${slug}" já existe e pertence a outro dono (não a ${email}). ` +
        'Nada foi alterado: a marca não foi aplicada.',
    );
    this.name = 'PilotSlugTakenError';
  }
}

/** O slug existe e nenhum dono (`role = owner`) dele tem o e-mail do piloto? */
async function ownedBySomeoneElse(ownerDb: OwnerDb, slug: string, email: string) {
  const { rows } = await ownerDb.query<{ exists: boolean; ours: boolean }>(
    `select true as exists,
            exists (
              select 1 from member m join "user" u on u.id = m.user_id
              where m.organization_id = o.id and m.role = 'owner' and lower(u.email) = lower($2)
            ) as ours
     from organization o where o.slug = $1`,
    [slug, email],
  );
  return rows.length > 0 && !rows[0]!.ours;
}

/**
 * Hotel piloto: os mesmos quartos, tarifas e reservas do demo, com nome próprio e a marca
 * aplicada pelo único escritor (`setTenantBrand`, conexão owner). Idempotente: o hotel só nasce
 * uma vez e a marca só é gravada (com audit) quando ainda não é a pedida. Se o slug já é de
 * outro dono, recusa antes de tudo: o seed não toma (nem marca) o hotel de ninguém.
 */
export async function seedPilot(
  ownerDb: OwnerDb,
  options: SeedPilotOptions,
): Promise<SeedDemoResult & { brandChanged: boolean }> {
  const { brandKey, ...demo } = options;
  if (await ownedBySomeoneElse(ownerDb, demo.slug, demo.email)) {
    throw new PilotSlugTakenError(demo.slug, demo.email);
  }
  const result = await seedDemo(demo);
  const current = await getPublicBrand(result.slug);
  if (current?.brand.key === brandKey) return { ...result, brandChanged: false };
  await setTenantBrand(ownerDb, { tenantSlug: result.slug, brandKey });
  return { ...result, brandChanged: true };
}
