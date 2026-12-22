import { recordAudit } from '@/modules/audit/audit';
import { type OwnerDb, setTenantBrand } from '@/modules/tenants/brand';
import { getPublicBrand } from '@/modules/tenants/public-brand';
import { withTenant } from '@/server/db/tenant';

import { createLiderRooms } from './seed-lider-inventory';
import { activatePilotSubscription } from './seed-pilot';

const LIDER_BRAND = 'hotel-lider';

export class LiderHotelNotFoundError extends Error {
  constructor(slug: string) {
    super(`Hotel "${slug}" não encontrado (ou sem dono). Cadastre-o em /cadastro antes.`);
    this.name = 'LiderHotelNotFoundError';
  }
}

export interface SetupLiderResult {
  tenantId: string;
  roomsCreated: number;
  brandChanged: boolean;
}

/**
 * Prepara o Hotel Líder de verdade (produção) num hotel já cadastrado pelo dono em /cadastro:
 * marca `hotel-lider`, as categorias e os 48 apartamentos da planta com a tarifa padrão e a
 * assinatura do piloto ativa. Diferente do seed, não cria nada de exemplo: nenhuma reserva,
 * hóspede, bloqueio, consumo nem chave Pix. Idempotente: rodar de novo não duplica nada.
 */
export async function setupLiderProduction(
  ownerDb: OwnerDb,
  options: { slug: string; now?: Date },
): Promise<SetupLiderResult> {
  const { rows } = await ownerDb.query<{ tenantId: string; userId: string | null }>(
    `select o.id as "tenantId",
            (select m.user_id from member m
             where m.organization_id = o.id and m.role = 'owner'
             order by m.created_at limit 1) as "userId"
     from organization o where o.slug = $1`,
    [options.slug],
  );
  const hotel = rows[0];
  if (!hotel?.userId) throw new LiderHotelNotFoundError(options.slug);
  const { tenantId, userId } = hotel;

  const roomsCreated = await withTenant(tenantId, async (tx) => {
    await tx.$queryRaw`select pg_advisory_xact_lock(hashtextextended(${tenantId}, 0))::text`;
    const created = await createLiderRooms(tx, tenantId, userId);
    if (created.size > 0) {
      await recordAudit(tx, {
        actorUserId: userId,
        action: 'pilot.production_setup',
        entity: 'tenant',
        entityId: tenantId,
        metadata: { rooms: created.size },
      });
    }
    return created.size;
  });

  await activatePilotSubscription(tenantId, options.now ?? new Date());
  const brand = await getPublicBrand(options.slug);
  const brandChanged = brand?.brand.key !== LIDER_BRAND;
  if (brandChanged)
    await setTenantBrand(ownerDb, { tenantSlug: options.slug, brandKey: LIDER_BRAND });
  return { tenantId, roomsCreated, brandChanged };
}
