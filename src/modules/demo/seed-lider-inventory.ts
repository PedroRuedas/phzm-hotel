import { hotelLiderFloorPlan } from '@/brands/hotel-lider/floor-plan';
import { addDays, type LocalDate, startOfDayIn, todayIn, toDbDate } from '@/lib/dates';
import { recordAudit } from '@/modules/audit/audit';
import { markRoomsDirty } from '@/modules/housekeeping/status';
import { createDefaultRatePlan, DEFAULT_RATE_PLAN_NAME } from '@/modules/rates/policy';
import { writeMaintenanceBlock } from '@/modules/reservations/blocks';
import { bookDeskReservation } from '@/modules/reservations/desk';
import { type TenantTx, withTenant } from '@/server/db/tenant';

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
    // pedidos de reembolso → hóspedes da reserva → reserva → regras, tarifas e quartos → tipo.
    await tx.roomOccupancy.deleteMany({ where: { tenantId, roomId: { in: rooms } } });
    await tx.stay.deleteMany({ where: { tenantId, reservationId: { in: reservations } } });
    await tx.block.deleteMany({ where: { tenantId, roomId: { in: rooms } } });
    await tx.refundRequest.deleteMany({ where: { tenantId, reservationId: { in: reservations } } });
    await tx.payment.deleteMany({
      where: { tenantId, reservationId: { in: reservations }, refundOfPaymentId: { not: null } },
    });
    await tx.payment.deleteMany({ where: { tenantId, reservationId: { in: reservations } } });
    // Fase 5B: a migração criou a linha do hóspede principal de cada reserva antiga.
    await tx.reservationGuest.deleteMany({
      where: { tenantId, reservationId: { in: reservations } },
    });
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

/**
 * Categorias, tarifa padrão e os 48 apartamentos da planta do Hotel Líder, sem nenhum dado de
 * exemplo. Idempotente: categoria já existente fica como está e apartamento repetido é pulado.
 * Devolve os apartamentos criados nesta chamada (nome → quarto e tarifa).
 */
export async function createLiderRooms(tx: TenantTx, tenantId: string, userId: string) {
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
        rooms.set(room.name, { roomId: room.id, ratePlanId: type.ratePlanId });
      }
    }
  }
  return rooms;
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
    const all = await createLiderRooms(tx, tenantId, userId);
    const fixtures = new Set(['02', '08', '16', '33', '48', '76', '82']);
    const rooms = new Map([...all].filter(([name]) => fixtures.has(name)));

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

const OPERATIONS_SEEDED = 'pilot.operations_seeded';

/** Os 7 apartamentos da demo de hoje (HLP001, HLP002 e a manutenção): ficam de fora. */
const TODAY_FIXTURES = new Set(['02', '08', '16', '33', '48', '76', '82']);

interface PastCharge {
  description: string;
  quantity: number;
  unitPrice: number;
  /** Dia da estadia em que foi lançado (0 = dia da chegada). */
  day: number;
}

interface PastStay {
  code: string;
  guest: string;
  /** Índice em `hotelLiderFloorPlan.categories`. */
  category: number;
  /** Chegada relativa a hoje (negativo = no passado). */
  from: number;
  nights: number;
  method: 'PIX_MANUAL' | 'CASH' | 'CARD_DESK';
  charges: PastCharge[];
}

/**
 * Hospedagens já encerradas nos últimos 12 dias, para os Indicadores e a Governança terem o
 * que mostrar: diárias, consumos, pagamentos aprovados e os quartos que saíram hoje, sujos.
 */
const PAST_STAYS: PastStay[] = [
  {
    code: 'HLP101',
    guest: 'Mariana Albuquerque',
    category: 0,
    from: -12,
    nights: 3,
    method: 'PIX_MANUAL',
    charges: [
      { description: 'Frigobar', quantity: 2, unitPrice: 800, day: 0 },
      { description: 'Jantar', quantity: 1, unitPrice: 6200, day: 1 },
    ],
  },
  {
    code: 'HLP102',
    guest: 'Rafael Tavares',
    category: 1,
    from: -9,
    nights: 3,
    method: 'CARD_DESK',
    charges: [{ description: 'Lavanderia', quantity: 1, unitPrice: 3500, day: 1 }],
  },
  {
    code: 'HLP103',
    guest: 'Beatriz Nogueira',
    category: 0,
    from: -6,
    nights: 3,
    method: 'CASH',
    charges: [{ description: 'Café da manhã extra', quantity: 2, unitPrice: 2500, day: 0 }],
  },
  {
    code: 'HLP104',
    guest: 'Carlos Menezes',
    category: 1,
    from: -3,
    nights: 3,
    method: 'PIX_MANUAL',
    charges: [{ description: 'Frigobar', quantity: 1, unitPrice: 1200, day: 1 }],
  },
  {
    code: 'HLP105',
    guest: 'Juliana Prado',
    category: 0,
    from: -2,
    nights: 2,
    method: 'CARD_DESK',
    charges: [{ description: 'Estacionamento', quantity: 2, unitPrice: 3000, day: 0 }],
  },
  {
    code: 'HLP106',
    guest: 'Otávio Lacerda',
    category: 1,
    from: -1,
    nights: 1,
    method: 'CASH',
    charges: [],
  },
];

export const PILOT_PAST_GUESTS = PAST_STAYS.map((s) => s.guest);

const HOUR_MS = 3600 * 1000;

/**
 * Operação de exemplo do Hotel Líder (Fase 5A): seis hospedagens encerradas nos últimos 12
 * dias, com consumos na conta e pagamento aprovado na saída, e os quartos que saíram hoje
 * marcados como sujos. Só grava (nada é apagado). Cada estadia vai para o primeiro apartamento
 * livre da categoria; sem nenhum livre, ela fica de fora. Um marcador no audit faz rodar uma
 * vez só. Devolve quantas reservas criou (0 se já tinha rodado).
 */
export async function seedLiderOperations(
  tenantId: string,
  userId: string,
  now: Date,
): Promise<number> {
  return withTenant(tenantId, async (tx) => {
    await tx.$queryRaw`select pg_advisory_xact_lock(hashtextextended(${tenantId}, 0))::text`;
    const seeded = await tx.auditLog.findFirst({
      where: { tenantId, action: OPERATIONS_SEEDED },
      select: { id: true },
    });
    if (seeded) return 0;

    const { timezone } = await tx.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { timezone: true },
    });
    const today = todayIn(timezone, now);
    // Nunca no futuro: rodando de madrugada, o "10h de hoje" ainda não chegou.
    const at = (date: LocalDate, hour: number) =>
      new Date(Math.min(startOfDayIn(timezone, date).getTime() + hour * HOUR_MS, now.getTime()));

    const used = new Set<string>();
    const dirty: string[] = [];
    let created = 0;
    for (const past of PAST_STAYS) {
      const checkIn = addDays(today, past.from);
      const checkOut = addDays(checkIn, past.nights);
      const category = hotelLiderFloorPlan.categories[past.category]!.name;
      const candidates = await tx.room.findMany({
        where: { tenantId, active: true, roomType: { name: category } },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        select: { id: true, name: true, roomTypeId: true },
      });
      let room: (typeof candidates)[number] | undefined;
      for (const candidate of candidates) {
        if (TODAY_FIXTURES.has(candidate.name) || used.has(candidate.id)) continue;
        const busy = await tx.roomOccupancy.count({
          where: {
            tenantId,
            roomId: candidate.id,
            active: true,
            startDate: { lt: toDbDate(checkOut) },
            endDate: { gt: toDbDate(checkIn) },
          },
        });
        if (busy === 0) {
          room = candidate;
          break;
        }
      }
      if (!room) continue;
      const plan = await tx.ratePlan.findUnique({
        where: {
          tenantId_roomTypeId_name: {
            tenantId,
            roomTypeId: room.roomTypeId,
            name: DEFAULT_RATE_PLAN_NAME,
          },
        },
        select: { id: true },
      });
      if (!plan) continue;
      used.add(room.id);

      const { reservationId } = await bookDeskReservation(tx, {
        tenantId,
        userId,
        code: past.code,
        now,
        input: {
          guest: { name: past.guest },
          stays: [{ roomId: room.id, ratePlanId: plan.id, checkIn, checkOut, adults: 2 }],
        },
      });
      const { total } = await tx.reservation.update({
        where: { id: reservationId, tenantId },
        data: { status: 'CHECKED_OUT', createdAt: at(addDays(checkIn, -7), 15) },
        select: { total: true },
      });
      const stay = await tx.stay.findFirstOrThrow({
        where: { tenantId, reservationId },
        select: { id: true },
      });
      let extras = 0;
      for (const charge of past.charges) {
        const amount = charge.quantity * charge.unitPrice;
        extras += amount;
        await tx.folioItem.create({
          data: {
            tenantId,
            reservationId,
            stayId: stay.id,
            description: charge.description,
            quantity: charge.quantity,
            unitPrice: charge.unitPrice,
            amount,
            createdBy: userId,
            createdAt: at(addDays(checkIn, charge.day), 20),
          },
        });
      }
      const paidAt = at(checkOut, 10);
      await tx.payment.create({
        data: {
          tenantId,
          reservationId,
          kind: 'BALANCE',
          method: past.method,
          amount: total + extras,
          status: 'APPROVED',
          confirmedByUserId: userId,
          createdAt: paidAt,
          approvedAt: paidAt,
        },
      });
      if (checkOut === today) dirty.push(room.id);
      created++;
    }

    // Saíram hoje: os quartos esperam a limpeza, como depois de um check-out de verdade.
    await markRoomsDirty(tx, { tenantId, roomIds: dirty, actorUserId: userId, source: 'CHECKOUT' });
    await recordAudit(tx, {
      actorUserId: userId,
      action: OPERATIONS_SEEDED,
      entity: 'tenant',
      entityId: tenantId,
      metadata: { reservations: created, dirtyRooms: dirty.length },
    });
    return created;
  });
}
