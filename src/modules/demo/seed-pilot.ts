import { hotelLiderFloorPlan } from '@/brands/hotel-lider/floor-plan';
import { addDays, todayIn } from '@/lib/dates';
import { recordAudit } from '@/modules/audit/audit';
import { subscriptionState } from '@/modules/billing/state';
import { addCalendarMonths } from '@/modules/billing/subscription-sync';
import { createPublicReservation } from '@/modules/booking/public-booking';
import {
  connectTestAccount,
  type ConnectDeps,
  getConnectionView,
} from '@/modules/payments/connection';
import { updateTenantSettings } from '@/modules/settings/settings';
import { withTenant } from '@/server/db/tenant';
import { type OwnerDb, setTenantBrand } from '@/modules/tenants/brand';
import { getPublicBrand } from '@/modules/tenants/public-brand';
import { registerHotel } from '@/modules/tenants/register-hotel';

import { type SeedDemoOptions, type SeedDemoResult, seedDemo, signIn } from './seed-demo';
import {
  pruneLegacyLiderInventory,
  seedLiderInventory,
  seedLiderOperations,
} from './seed-lider-inventory';

export const PILOT = {
  slug: 'hotel-lider',
  email: 'lider@phzm.local',
  hotelName: 'Hotel Líder',
  // A tela Hoje saúda pelo primeiro nome: "Bom te ver por aqui, Equipe."
  ownerName: 'Equipe Hotel Líder',
  brandKey: 'hotel-lider',
} as const;

/** Pix FICTÍCIO, só para testar a página pública. Nunca é uma chave real. */
export const PILOT_PIX = {
  pixKey: 'pix-teste@phzm.local',
  pixKeyType: 'EMAIL',
  pixHolderName: 'Hotel Líder (teste)',
} as const;

/** Hóspede da reserva de exemplo do site; é a chave de idempotência. */
export const PILOT_SAMPLE_GUEST_EMAIL = 'hospede-exemplo@phzm.local';

const PILOT_TIMEZONE = 'America/Sao_Paulo';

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
  deps: Pick<ConnectDeps, 'mp'> = {},
): Promise<SeedDemoResult & { brandChanged: boolean }> {
  const { brandKey, ...demo } = options;
  const existing = await findPilotOwner(ownerDb, demo.slug, demo.email);
  // Um piloto antigo com o teste vencido pode estar suspenso, e o seed usa ações que o suspenso
  // e o restrito recusam (reserva, configurações): a assinatura é ativada antes delas.
  const now = demo.now ?? new Date();
  let result: SeedDemoResult;
  if (demo.slug === PILOT.slug) {
    const hotel =
      existing ??
      (await registerHotel({
        acceptTerms: true,
        slug: demo.slug,
        email: demo.email,
        password: demo.password,
        hotelName: demo.hotelName,
        ownerName: demo.ownerName ?? PILOT.ownerName,
      }));
    // A limpeza só apaga e pode recusar: vem antes, para uma recusa não mudar nada.
    const removed = await pruneLegacyLiderInventory(hotel.tenantId, hotel.userId!);
    if (removed.length > 0) {
      demo.log?.(`Tipos antigos da demo removidos do Hotel Líder: ${removed.join(', ')}.`);
    }
    await activatePilotSubscription(hotel.tenantId, now);
    const seeded = await seedLiderInventory(hotel.tenantId, hotel.userId!, demo.now ?? new Date());
    if (seeded) demo.log?.('Inventário do Hotel Líder preparado com 48 apartamentos.');
    const operated = await seedLiderOperations(
      hotel.tenantId,
      hotel.userId!,
      demo.now ?? new Date(),
    );
    if (operated > 0) {
      demo.log?.(
        `${operated} hospedagens encerradas de exemplo, com consumos e pagamentos; quartos de quem saiu hoje estão sujos.`,
      );
    }
    result = { created: !existing, slug: demo.slug, email: demo.email };
  } else {
    if (existing) await activatePilotSubscription(existing.tenantId, now);
    result = await seedDemo(demo);
    if (!existing) {
      const created = await findPilotOwner(ownerDb, demo.slug, demo.email);
      if (created) await activatePilotSubscription(created.tenantId, now);
    }
  }
  const headers = await signIn(demo.email, demo.password);
  await seedPilotBooking(ownerDb, result.slug, headers, demo);
  const current = await getPublicBrand(result.slug);
  const brandChanged = current?.brand.key !== brandKey;
  if (brandChanged) await setTenantBrand(ownerDb, { tenantSlug: result.slug, brandKey });

  if (process.env.NODE_ENV !== 'production' && process.env.MP_TEST_ACCESS_TOKEN?.trim()) {
    const { status } = await getConnectionView(headers, result.slug);
    if (status !== 'CONNECTED') {
      await connectTestAccount(headers, result.slug, deps);
      demo.log?.('Conta de teste do Mercado Pago conectada.');
    }
  }
  return { ...result, brandChanged };
}

/**
 * O piloto fica numa assinatura paga (D10): plano `HOTEL`, período de 1 ano a partir da
 * execução e status `ACTIVE`. Idempotente: com um período ainda em vigor, não mexe nas datas;
 * só renova quando não há período ou ele já venceu. O status sai das datas, como no job.
 */
export async function activatePilotSubscription(tenantId: string, now: Date): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    await tx.$queryRaw`select id from tenant where id = ${tenantId}::uuid for update`;
    const tenant = await tx.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { status: true, timezone: true, trialEndsAt: true },
    });
    const current = await tx.subscription.findUnique({
      where: { tenantId },
      select: { plan: true, currentPeriodEnd: true },
    });
    const inForce = current?.currentPeriodEnd && current.currentPeriodEnd.getTime() > now.getTime();
    const currentPeriodEnd = inForce ? current.currentPeriodEnd! : addCalendarMonths(now, 12);
    if (!current || current.plan !== 'HOTEL' || !inForce) {
      await tx.subscription.upsert({
        where: { tenantId },
        create: { tenantId, plan: 'HOTEL', billingCycle: 'YEARLY', currentPeriodEnd },
        update: { plan: 'HOTEL', billingCycle: 'YEARLY', currentPeriodEnd },
      });
    }
    const status = subscriptionState(
      now,
      { trialEndsAt: tenant.trialEndsAt, currentPeriodEnd },
      tenant.timezone,
    );
    if (status !== tenant.status) {
      await tx.tenant.update({ where: { id: tenantId }, data: { status } });
      await recordAudit(tx, {
        actorUserId: null,
        action: 'subscription.status_changed',
        entity: 'tenant',
        entityId: tenantId,
        metadata: { from: tenant.status, to: status, source: 'seed.pilot' },
      });
    }
  });
}

/** Prazo do sinal da reserva de exemplo do piloto: 7 dias. */
const SAMPLE_HOLD_MS = 7 * 24 * 3600 * 1000;

/**
 * Liga a página pública com a chave Pix de teste (sobrescreve o que houver, é só dado de
 * desenvolvimento) e cria UMA reserva PENDING de exemplo pelo caminho do site, com token e
 * prazo (hold) de 7 dias. Uma reserva do hóspede de exemplo marca que ela já existe: rodar de
 * novo não duplica. No Hotel Líder ela vai para uma categoria da planta (a 1ª).
 */
async function seedPilotBooking(
  ownerDb: OwnerDb,
  slug: string,
  headers: Headers,
  options: SeedDemoOptions,
) {
  const log = options.log ?? (() => {});
  await updateTenantSettings(headers, slug, { publicBookingEnabled: true, ...PILOT_PIX });

  const { rows } = await ownerDb.query<{ id: string; has: boolean }>(
    `select o.id,
            exists (select 1 from reservation r
                    join guest g on g.id = r.guest_id and g.tenant_id = r.tenant_id
                    where r.tenant_id = o.id and g.email = $2) as has
     from organization o where o.slug = $1`,
    [slug, PILOT_SAMPLE_GUEST_EMAIL],
  );
  const tenant = rows[0];
  if (!tenant) throw new Error(`Hotel "${slug}" não encontrado.`);
  if (tenant.has) return;

  const now = options.now ?? new Date();
  const checkIn = addDays(todayIn(PILOT_TIMEZONE, now), 30);
  const plan = await withTenant(tenant.id, (tx) =>
    tx.ratePlan.findFirst({
      where: {
        tenantId: tenant.id,
        active: true,
        publicVisible: true,
        ...(slug === PILOT.slug && {
          roomType: { name: hotelLiderFloorPlan.categories[0]!.name },
        }),
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true, roomTypeId: true },
    }),
  );
  if (!plan) throw new Error('Nenhuma tarifa pública para a reserva de exemplo.');
  const { code } = await createPublicReservation(
    slug,
    {
      guest: { name: 'Hóspede Exemplo', phone: '+5511900000000', email: PILOT_SAMPLE_GUEST_EMAIL },
      items: [
        {
          roomTypeId: plan.roomTypeId,
          ratePlanId: plan.id,
          checkIn,
          checkOut: addDays(checkIn, 2),
          adults: 2,
        },
      ],
      consent: true,
    },
    // Chave do limite por IP própria do hotel: rodar o seed várias vezes não o esgota.
    `seed:${slug}`,
    { now: () => now },
  );
  // Só no seed: prazo de 7 dias em vez do `siteHoldMinutes`, para o worker não expirar a
  // reserva de exemplo assim que roda (a página do hóspede e a fila "aguardando sinal" ficam
  // com algo para mostrar). Pela conexão owner, que é a do seed.
  await ownerDb.query(
    `update reservation set hold_expires_at = $3 where tenant_id = $1 and code = $2`,
    [tenant.id, code, new Date(now.getTime() + SAMPLE_HOLD_MS)],
  );
  log(`Reserva de exemplo ${code} (PENDING, pelo site, prazo de 7 dias) criada.`);
}
