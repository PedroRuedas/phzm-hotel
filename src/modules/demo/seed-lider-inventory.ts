import { hotelLiderFloorPlan } from '@/brands/hotel-lider/floor-plan';
import { addDays, todayIn } from '@/lib/dates';
import { recordAudit } from '@/modules/audit/audit';
import { createDefaultRatePlan, DEFAULT_RATE_PLAN_NAME } from '@/modules/rates/policy';
import { writeMaintenanceBlock } from '@/modules/reservations/blocks';
import { bookDeskReservation } from '@/modules/reservations/desk';
import { withTenant } from '@/server/db/tenant';

import { isLocalDatabaseUrl } from './pilot-password';

const INVENTORY_SEEDED = 'pilot.inventory_seeded';
const LEGACY_REMOVED = 'pilot.legacy_inventory_removed';

export class RemoteDatabasePruneError extends Error {
  constructor() {
    super(
      'Recusado: banco fora desta máquina (DATABASE_URL não é localhost, 127.0.0.1 nem ::1). ' +
        'A limpeza dos tipos antigos da demo do Hotel Líder só roda em banco local; nada foi apagado.',
    );
    this.name = 'RemoteDatabasePruneError';
  }
}

export class LegacyInventoryInUseError extends Error {
  constructor(codes: string[]) {
    super(
      `As reservas ${codes.join(', ')} têm estadias nos tipos antigos e nos do Hotel Líder. ` +
        'Nada foi apagado: resolva essas reservas no painel e rode o seed de novo.',
    );
    this.name = 'LegacyInventoryInUseError';
  }
}

/**
 * Deixa o Hotel Líder só com as categorias da planta (`hotelLiderFloorPlan.categories`).
 * Bancos semeados por uma versão antiga do seed têm também os tipos da demo ("Standard",
 * "Suíte Vista Mar"): eles saem com quartos, tarifas, regras de preço e a demo pendurada
 * nesses quartos (reservas com todas as estadias neles, bloqueios, ocupações, pagamentos e
 * pedidos de reembolso). Reserva que mistura quartos antigos e do Líder: recusa sem apagar
 * nada; banco fora desta máquina, também recusa. Também liga `guestPicksUnit` nas categorias
 * do Líder. Idempotente; só para o seed.
 * Devolve os nomes dos tipos removidos.
 */
export async function pruneLegacyLiderInventory(
  tenantId: string,
  userId: string,
  databaseUrl: string | undefined = process.env.DATABASE_URL,
) {
  const names = hotelLiderFloorPlan.categories.map((c) => c.name);
  return withTenant(tenantId, async (tx) => {
    await tx.$queryRaw`select pg_advisory_xact_lock(hashtextextended(${tenantId}, 0))::text`;
    // O seed força guestPicksUnit nas categorias do Líder (a planta 3D escolhe a unidade).
    await tx.roomType.updateMany({
      where: { tenantId, name: { in: names }, guestPicksUnit: false },
      data: { guestPicksUnit: true },
    });
    const types = await tx.roomType.findMany({
      where: { tenantId, name: { notIn: names } },
      select: { id: true, name: true },
    });
    if (types.length === 0) return [];
    // Apagar é só para a demo no banco local, nunca num banco remoto (staging, produção).
    if (!isLocalDatabaseUrl(databaseUrl)) throw new RemoteDatabasePruneError();
    const typeIds = types.map((t) => t.id);
    const rooms = (
      await tx.room.findMany({
        where: { tenantId, roomTypeId: { in: typeIds } },
        select: { id: true },
      })
    ).map((r) => r.id);
    const plans = (
      await tx.ratePlan.findMany({
        where: { tenantId, roomTypeId: { in: typeIds } },
        select: { id: true },
      })
    ).map((p) => p.id);

    // Reservas com alguma estadia num quarto ou tarifa antiga; todas as estadias delas
    // precisam ser antigas, senão apagar deixaria a reserva pela metade.
    const touched = await tx.reservation.findMany({
      where: {
        tenantId,
        stays: { some: { OR: [{ roomId: { in: rooms } }, { ratePlanId: { in: plans } }] } },
      },
      select: {
        id: true,
        code: true,
        stays: { select: { roomId: true, ratePlanId: true } },
      },
    });
    const mixed = touched.filter((r) =>
      r.stays.some((s) => !rooms.includes(s.roomId) || !plans.includes(s.ratePlanId)),
    );
    if (mixed.length > 0) throw new LegacyInventoryInUseError(mixed.map((r) => r.code).sort());
    const reservations = touched.map((r) => r.id);

    // Ordem das FKs (todas ON DELETE RESTRICT): ocupação → estadia/bloqueio → pagamentos e
    // pedidos de reembolso → reserva → regras, tarifas e quartos → tipo.
    await tx.roomOccupancy.deleteMany({ where: { tenantId, roomId: { in: rooms } } });
    await tx.stay.deleteMany({ where: { tenantId, reservationId: { in: reservations } } });
    await tx.block.deleteMany({ where: { tenantId, roomId: { in: rooms } } });
    await tx.refundRequest.deleteMany({ where: { tenantId, reservationId: { in: reservations } } });
    await tx.payment.deleteMany({
      where: { tenantId, reservationId: { in: reservations }, refundOfPaymentId: { not: null } },
    });
    await tx.payment.deleteMany({ where: { tenantId, reservationId: { in: reservations } } });
    await tx.reservation.deleteMany({ where: { tenantId, id: { in: reservations } } });
    await tx.priceRule.deleteMany({ where: { tenantId, roomTypeId: { in: typeIds } } });
    await tx.ratePlan.deleteMany({ where: { tenantId, id: { in: plans } } });
    await tx.room.deleteMany({ where: { tenantId, id: { in: rooms } } });
    await tx.roomType.deleteMany({ where: { tenantId, id: { in: typeIds } } });

    const removedRoomTypes = types.map((t) => t.name).sort();
    await recordAudit(tx, {
      actorUserId: userId,
      action: LEGACY_REMOVED,
      entity: 'tenant',
      entityId: tenantId,
      metadata: { removedRoomTypes, rooms: rooms.length, reservations: reservations.length },
    });
    return removedRoomTypes;
  });
}

export async function seedLiderInventory(tenantId: string, userId: string, now: Date) {
  return withTenant(tenantId, async (tx) => {
    // Serializa execuções do seed. O marcador e todas as alterações são atômicos.
    await tx.$queryRaw`select pg_advisory_xact_lock(hashtextextended(${tenantId}, 0))::text`;
    const seeded = await tx.auditLog.findFirst({
      where: { tenantId, action: INVENTORY_SEEDED },
      select: { id: true },
    });
    if (seeded) return false;

    const { timezone } = await tx.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { timezone: true },
    });
    const types = new Map<string, { roomTypeId: string; ratePlanId: string }>();
    for (const category of hotelLiderFloorPlan.categories) {
      const type = await tx.roomType.upsert({
        where: { tenantId_name: { tenantId, name: category.name } },
        update: {},
        create: {
          tenantId,
          name: category.name,
          description: category.description,
          photos: [],
          baseOccupancy: 1,
          maxOccupancy: 3,
          basePrice: category.prices[0],
          extraAdultPrice: category.prices[1] - category.prices[0],
          // A unidade escolhida na planta 3D é a unidade reservada.
          guestPicksUnit: true,
        },
        select: { id: true },
      });
      const plan = await tx.ratePlan.findUnique({
        where: {
          tenantId_roomTypeId_name: { tenantId, roomTypeId: type.id, name: DEFAULT_RATE_PLAN_NAME },
        },
        select: { id: true, active: true },
      });
      const ratePlan =
        plan ??
        (await createDefaultRatePlan(tx, { tenantId, roomTypeId: type.id, actorUserId: userId }));
      if (plan && !plan.active) {
        await tx.ratePlan.update({ where: { id: plan.id, tenantId }, data: { active: true } });
      }
      types.set(category.name, { roomTypeId: type.id, ratePlanId: ratePlan.id });
    }

    const fixtures = new Set(['02', '08', '16', '33', '48', '76', '82']);
    const rooms = new Map<string, { roomId: string; ratePlanId: string }>();
    let sortOrder = 0;
    for (const floor of hotelLiderFloorPlan.floors) {
      for (const wing of floor.wings) {
        const type = types.get(wing.category)!;
        const created = await tx.room.createManyAndReturn({
          data: wing.rooms.map(({ number }) => ({
            tenantId,
            roomTypeId: type.roomTypeId,
            name: number,
            floor: floor.id,
            sortOrder: sortOrder++,
          })),
          skipDuplicates: true,
          select: { id: true, name: true },
        });
        for (const room of created) {
          if (fixtures.has(room.name)) {
            rooms.set(room.name, { roomId: room.id, ratePlanId: type.ratePlanId });
          }
        }
      }
    }

    const today = todayIn(timezone, now);
    const checkOut = addDays(today, 2);
    const stays = (numbers: string[], adults: number) =>
      numbers.flatMap((number) => {
        const room = rooms.get(number);
        return room ? [{ ...room, checkIn: today, checkOut, adults }] : [];
      });
    for (const [code, group] of [
      ['HLP001', stays(['02', '08', '16'], 2)],
      ['HLP002', stays(['33', '48', '76'], 1)],
    ] as const) {
      if (group.length === 0) continue;
      await bookDeskReservation(tx, {
        tenantId,
        userId,
        code,
        now,
        input: { guest: { name: `Hóspede de exemplo ${code}` }, stays: group },
      });
    }

    const blocked = rooms.get('82');
    if (blocked) {
      await writeMaintenanceBlock(tx, {
        tenantId,
        userId,
        input: {
          roomId: blocked.roomId,
          startDate: today,
          endDate: checkOut,
          reason: 'Manutenção da unidade',
        },
      });
    }
    await recordAudit(tx, {
      actorUserId: userId,
      action: INVENTORY_SEEDED,
      entity: 'tenant',
      entityId: tenantId,
    });
    return true;
  });
}
