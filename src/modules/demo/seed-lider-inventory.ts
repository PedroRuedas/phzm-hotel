import { hotelLiderFloorPlan } from '@/brands/hotel-lider/floor-plan';
import { addDays, todayIn } from '@/lib/dates';
import { recordAudit } from '@/modules/audit/audit';
import { createDefaultRatePlan, DEFAULT_RATE_PLAN_NAME } from '@/modules/rates/policy';
import { writeMaintenanceBlock } from '@/modules/reservations/blocks';
import { bookDeskReservation } from '@/modules/reservations/desk';
import { withTenant } from '@/server/db/tenant';

const INVENTORY_SEEDED = 'pilot.inventory_seeded';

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
