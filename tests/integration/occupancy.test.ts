import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ZodError } from 'zod';

import type { PrismaClient } from '@/generated/prisma/client';
import { RoomHasFutureStaysError, createRoomType, updateRoom } from '@/modules/inventory/inventory';
import {
  OccupancyOwnerMismatchError,
  RoomInactiveError,
  RoomUnavailableError,
  findAvailableRooms,
  listAvailableRooms,
  occupy,
  release,
  reshape,
} from '@/modules/reservations/occupancy';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { ForbiddenError, NotFoundError } from '@/server/auth/errors';
import { createPrismaClient, db } from '@/server/db/client';
import { type TenantTx, withTenant } from '@/server/db/tenant';
import { type LocalDate, addDays, fromDbDate, todayIn } from '@/lib/dates';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner } from '../setup/factories';

const PASSWORD = 'senha-super-segura';
const d = (s: string) => s as LocalDate;

let owner: pg.Client;
/** Cliente próprio com pool folgado: os 10 occupy() concorrentes precisam de 10 conexões. */
let wide: PrismaClient;

interface Hotel {
  tenantId: string;
  slug: string;
  headers: Headers;
  roomTypeId: string;
  ratePlanId: string;
  guestId: string;
}

async function hotel(tag: string): Promise<Hotel> {
  // Slugs `hotel-occ-*` com sufixo aleatório: o banco de teste é compartilhado entre arquivos.
  const suffix = `occ-${tag}-${randomUUID().slice(0, 6)}`;
  const email = `${suffix}@example.com`;
  const slug = `hotel-${suffix}`;
  const reg = await registerHotel({
    acceptTerms: true,
    ownerName: 'Maria Souza',
    email,
    password: PASSWORD,
    hotelName: `Hotel ${suffix}`,
    slug,
  });
  const headers = await signInHeaders(email, PASSWORD);
  const type = await createRoomType(headers, slug, {
    name: 'Standard',
    baseOccupancy: 2,
    maxOccupancy: 3,
    basePrice: 25000,
  });
  const { rows } = await owner.query<{ id: string }>(
    'select id from rate_plan where room_type_id = $1',
    [type.id],
  );
  const guestId = randomUUID();
  await owner.query(`insert into guest (id, tenant_id, name) values ($1, $2, 'Hóspede')`, [
    guestId,
    reg.tenantId,
  ]);
  return {
    tenantId: reg.tenantId,
    slug,
    headers,
    roomTypeId: type.id,
    ratePlanId: rows[0]!.id,
    guestId,
  };
}

async function newRoom(h: Hotel, overrides: { active?: boolean; roomTypeId?: string } = {}) {
  const { active } = overrides;
  return (
    await createRoomAsOwner(owner, h.tenantId, overrides.roomTypeId ?? h.roomTypeId, {
      ...(active !== undefined ? { active } : {}),
    })
  ).id;
}

/** Reserva + estadia (sem ocupação) na transação dada. */
async function newStay(
  tx: TenantTx,
  h: Hotel,
  roomId: string,
  checkIn: string,
  checkOut: string,
): Promise<string> {
  const reservation = await tx.reservation.create({
    data: {
      tenantId: h.tenantId,
      // Código de teste longo (sem colisão no unique (tenant_id, code)); o formato de 6
      // caracteres é da Tarefa 9.
      code: randomUUID().replaceAll('-', '').toUpperCase(),
      guestId: h.guestId,
      channel: 'DESK',
      status: 'CONFIRMED',
      total: 10000,
      policySnapshot: {},
    },
    select: { id: true },
  });
  const stay = await tx.stay.create({
    data: {
      tenantId: h.tenantId,
      reservationId: reservation.id,
      roomId,
      ratePlanId: h.ratePlanId,
      checkIn: new Date(`${checkIn}T00:00:00Z`),
      checkOut: new Date(`${checkOut}T00:00:00Z`),
      adults: 2,
      priceBreakdown: [],
      total: 10000,
    },
    select: { id: true },
  });
  return stay.id;
}

/** Estadia + ocupação ativa, numa transação só. */
function book(h: Hotel, roomId: string, checkIn: string, checkOut: string, client?: PrismaClient) {
  return withTenant(
    h.tenantId,
    async (tx) => {
      const stayId = await newStay(tx, h, roomId, checkIn, checkOut);
      await occupy(tx, {
        tenantId: h.tenantId,
        roomId,
        startDate: d(checkIn),
        endDate: d(checkOut),
        kind: 'STAY',
        stayId,
      });
      return stayId;
    },
    client,
  );
}

async function occupancyOf(stayId: string) {
  const { rows } = await owner.query<{
    room_id: string;
    start: string;
    end: string;
    active: boolean;
  }>(
    `select room_id, start_date::text as start, end_date::text as end, active
       from room_occupancy where stay_id = $1`,
    [stayId],
  );
  return rows;
}

let H: Hotel;

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
  wide = createPrismaClient(process.env.DATABASE_URL!, { max: 12 });
  H = await hotel('main');
});

afterAll(async () => {
  await owner.end();
  await wide.$disconnect();
  await db.$disconnect();
});

describe('occupy', () => {
  // Concorrência real: cada chamada no seu withTenant (sua transação e sua conexão, pool de
  // 12). Dez rodadas: sem o lock por quarto, a EXCLUDE às vezes entra em deadlock (40P01) e
  // estoura o timeout de 5 s da transação; mais rodadas tornam essa regressão visível.
  it('10 concurrent occupy() on same room/nights → exactly 1 fulfilled, 9 RoomUnavailableError', async () => {
    for (let round = 0; round < 10; round++) {
      const start = addDays(d('2030-01-01'), round * 3);
      const end = addDays(start, 2);
      const room = await newRoom(H);
      const results = await Promise.allSettled(
        Array.from({ length: 10 }, () => book(H, room, start, end, wide)),
      );
      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(rejected.map((r) => String(r.reason))).toEqual(
        Array.from({ length: 9 }, () => 'RoomUnavailableError: Quarto ocupado nessas datas.'),
      );
      expect(fulfilled).toHaveLength(1);
      for (const r of rejected) {
        expect(r.reason).toBeInstanceOf(RoomUnavailableError);
        expect(r.reason).toMatchObject({ roomId: room, startDate: start, endDate: end });
      }
      const { rows } = await owner.query(
        'select count(*)::int as n from room_occupancy where room_id = $1 and active',
        [room],
      );
      expect(rows[0].n).toBe(1);
    }
  });

  it("a conflict does not poison the caller's tx: the same tx keeps writing and commits", async () => {
    const room = await newRoom(H);
    const other = await newRoom(H);
    await book(H, room, '2030-02-10', '2030-02-13');
    const committed = await withTenant(H.tenantId, async (tx) => {
      // Duas falhas seguidas na mesma transação: savepoints com nomes que não colidem.
      for (const [start, end] of [
        ['2030-02-11', '2030-02-12'],
        ['2030-02-09', '2030-02-11'],
      ] as const) {
        const stayId = await newStay(tx, H, room, start, end);
        await expect(
          occupy(tx, {
            tenantId: H.tenantId,
            roomId: room,
            startDate: d(start),
            endDate: d(end),
            kind: 'STAY',
            stayId,
          }),
        ).rejects.toBeInstanceOf(RoomUnavailableError);
      }
      const stayId = await newStay(tx, H, other, '2030-02-10', '2030-02-13');
      await occupy(tx, {
        tenantId: H.tenantId,
        roomId: other,
        startDate: d('2030-02-10'),
        endDate: d('2030-02-13'),
        kind: 'STAY',
        stayId,
      });
      return stayId;
    });
    expect(await occupancyOf(committed)).toEqual([
      { room_id: other, start: '2030-02-10', end: '2030-02-13', active: true },
    ]);
  });

  it('occupy with room or dates different from the stay → OccupancyOwnerMismatchError', async () => {
    const room = await newRoom(H);
    const other = await newRoom(H);
    await withTenant(H.tenantId, async (tx) => {
      const stayId = await newStay(tx, H, room, '2030-03-10', '2030-03-13');
      for (const wrong of [
        { roomId: other, startDate: d('2030-03-10'), endDate: d('2030-03-13') },
        { roomId: room, startDate: d('2030-03-11'), endDate: d('2030-03-13') },
        { roomId: room, startDate: d('2030-03-10'), endDate: d('2030-03-14') },
      ]) {
        await expect(
          occupy(tx, { tenantId: H.tenantId, ...wrong, kind: 'STAY', stayId }),
        ).rejects.toBeInstanceOf(OccupancyOwnerMismatchError);
      }
    });
  });

  it("occupy for another tenant's stay → NotFoundError", async () => {
    const other = await hotel('other');
    const room = await newRoom(H);
    const stayOfH = await withTenant(H.tenantId, (tx) =>
      newStay(tx, H, room, '2030-04-10', '2030-04-12'),
    );
    await expect(
      withTenant(other.tenantId, (tx) =>
        occupy(tx, {
          tenantId: other.tenantId,
          roomId: room,
          startDate: d('2030-04-10'),
          endDate: d('2030-04-12'),
          kind: 'STAY',
          stayId: stayOfH,
        }),
      ),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('occupy for a block works and the block conflicts with stays', async () => {
    const room = await newRoom(H);
    const blockId = await withTenant(H.tenantId, async (tx) => {
      const block = await tx.block.create({
        data: {
          tenantId: H.tenantId,
          roomId: room,
          kind: 'MAINTENANCE',
          startDate: new Date('2030-05-10T00:00:00Z'),
          endDate: new Date('2030-05-12T00:00:00Z'),
        },
        select: { id: true },
      });
      await occupy(tx, {
        tenantId: H.tenantId,
        roomId: room,
        startDate: d('2030-05-10'),
        endDate: d('2030-05-12'),
        kind: 'BLOCK',
        blockId: block.id,
      });
      return block.id;
    });
    expect(blockId).toBeDefined();
    await expect(book(H, room, '2030-05-11', '2030-05-13')).rejects.toBeInstanceOf(
      RoomUnavailableError,
    );
  });
});

describe('reshape', () => {
  it('reshape stay onto its own nights shifted by one day succeeds', async () => {
    const room = await newRoom(H);
    const stayId = await book(H, room, '2030-06-10', '2030-06-13');
    await withTenant(H.tenantId, (tx) =>
      reshape(
        tx,
        { tenantId: H.tenantId, stayId },
        { roomId: room, startDate: d('2030-06-11'), endDate: d('2030-06-14') },
      ),
    );
    expect(await occupancyOf(stayId)).toEqual([
      { room_id: room, start: '2030-06-11', end: '2030-06-14', active: true },
    ]);
    const stay = await withTenant(H.tenantId, (tx) =>
      tx.stay.findFirstOrThrow({ where: { id: stayId, tenantId: H.tenantId } }),
    );
    expect([fromDbDate(stay.checkIn), fromDbDate(stay.checkOut)]).toEqual([
      '2030-06-11',
      '2030-06-14',
    ]);
  });

  it('reshape moves a stay to another room', async () => {
    const room = await newRoom(H);
    const target = await newRoom(H);
    const stayId = await book(H, room, '2030-06-20', '2030-06-22');
    await withTenant(H.tenantId, (tx) =>
      reshape(
        tx,
        { tenantId: H.tenantId, stayId },
        { roomId: target, startDate: d('2030-06-20'), endDate: d('2030-06-22') },
      ),
    );
    expect(await occupancyOf(stayId)).toEqual([
      { room_id: target, start: '2030-06-20', end: '2030-06-22', active: true },
    ]);
  });

  it('reshape onto another stay → RoomUnavailableError and original unchanged', async () => {
    const room = await newRoom(H);
    const target = await newRoom(H);
    const stayId = await book(H, room, '2030-07-10', '2030-07-13');
    await book(H, target, '2030-07-12', '2030-07-15');
    // A transação do chamador segue viva depois do erro e confirma o resto.
    const after = await withTenant(H.tenantId, async (tx) => {
      const err = await reshape(
        tx,
        { tenantId: H.tenantId, stayId },
        { roomId: target, startDate: d('2030-07-10'), endDate: d('2030-07-13') },
      ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RoomUnavailableError);
      expect(err).toMatchObject({ roomId: target, startDate: '2030-07-10', endDate: '2030-07-13' });
      return tx.stay.findFirstOrThrow({ where: { id: stayId, tenantId: H.tenantId } });
    });
    expect(after.roomId).toBe(room);
    expect(await occupancyOf(stayId)).toEqual([
      { room_id: room, start: '2030-07-10', end: '2030-07-13', active: true },
    ]);
  });

  it('reshape of a block follows the block row', async () => {
    const room = await newRoom(H);
    const blockId = await withTenant(H.tenantId, async (tx) => {
      const block = await tx.block.create({
        data: {
          tenantId: H.tenantId,
          roomId: room,
          kind: 'MAINTENANCE',
          startDate: new Date('2030-08-10T00:00:00Z'),
          endDate: new Date('2030-08-12T00:00:00Z'),
        },
        select: { id: true },
      });
      await occupy(tx, {
        tenantId: H.tenantId,
        roomId: room,
        startDate: d('2030-08-10'),
        endDate: d('2030-08-12'),
        kind: 'BLOCK',
        blockId: block.id,
      });
      await reshape(
        tx,
        { tenantId: H.tenantId, blockId: block.id },
        { roomId: room, startDate: d('2030-08-11'), endDate: d('2030-08-15') },
      );
      return block.id;
    });
    const { rows } = await owner.query(
      `select start_date::text as start, end_date::text as end from room_occupancy where block_id = $1`,
      [blockId],
    );
    expect(rows).toEqual([{ start: '2030-08-11', end: '2030-08-15' }]);
  });

  it("reshape of another tenant's stay → NotFoundError and nothing changes", async () => {
    const other = await hotel('reshape-other');
    const room = await newRoom(H);
    const stayId = await book(H, room, '2030-09-10', '2030-09-12');
    await expect(
      withTenant(other.tenantId, (tx) =>
        reshape(
          tx,
          { tenantId: other.tenantId, stayId },
          { roomId: room, startDate: d('2030-09-11'), endDate: d('2030-09-13') },
        ),
      ),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(await occupancyOf(stayId)).toEqual([
      { room_id: room, start: '2030-09-10', end: '2030-09-12', active: true },
    ]);
  });
});

describe('inactive rooms and concurrent moves (fix round 1)', () => {
  it('occupy on an inactive room → RoomInactiveError, nothing written', async () => {
    const room = await newRoom(H, { active: false });
    await expect(book(H, room, '2031-04-10', '2031-04-12')).rejects.toBeInstanceOf(
      RoomInactiveError,
    );
    const { rows } = await owner.query(
      'select count(*)::int as n from room_occupancy where room_id = $1',
      [room],
    );
    expect(rows[0].n).toBe(0);
  });

  it('reshape onto an inactive room → RoomInactiveError, stay unchanged', async () => {
    const room = await newRoom(H);
    const inactive = await newRoom(H, { active: false });
    const stayId = await book(H, room, '2031-05-10', '2031-05-12');
    await expect(
      withTenant(H.tenantId, (tx) =>
        reshape(
          tx,
          { tenantId: H.tenantId, stayId },
          { roomId: inactive, startDate: d('2031-05-10'), endDate: d('2031-05-12') },
        ),
      ),
    ).rejects.toBeInstanceOf(RoomInactiveError);
    expect(await occupancyOf(stayId)).toEqual([
      { room_id: room, start: '2031-05-10', end: '2031-05-12', active: true },
    ]);
  });

  // Troca cruzada concorrente: A leva stay1 de R1 para R2 enquanto B leva stay2 de R2 para
  // R1, nas mesmas noites. Sem travar também o quarto de ORIGEM, cada tupla nova espera a
  // tupla antiga da outra transação → 40P01. Com os dois quartos travados em ordem, a
  // primeira vê a outra estadia ainda no lugar (23P01) e desiste; a segunda então também vê
  // a primeira no lugar. Uma troca perfeita é impossível sem quarto livre, então o
  // resultado correto é: as duas recusam com RoomUnavailableError, nunca um 40P01 cru.
  it('concurrent cross-moves never deadlock: both settle with RoomUnavailableError', async () => {
    for (let round = 0; round < 10; round++) {
      const start = addDays(d('2031-06-01'), round * 3);
      const end = addDays(start, 2);
      const r1 = await newRoom(H);
      const r2 = await newRoom(H);
      const stay1 = await book(H, r1, start, end);
      const stay2 = await book(H, r2, start, end);
      const move = (stayId: string, roomId: string) =>
        withTenant(
          H.tenantId,
          (tx) =>
            reshape(
              tx,
              { tenantId: H.tenantId, stayId },
              { roomId, startDate: start, endDate: end },
            ),
          wide,
        );
      const results = await Promise.allSettled([move(stay1, r2), move(stay2, r1)]);
      expect(results.map((r) => (r.status === 'rejected' ? String(r.reason) : 'ok'))).toEqual([
        'RoomUnavailableError: Quarto ocupado nessas datas.',
        'RoomUnavailableError: Quarto ocupado nessas datas.',
      ]);
      expect((await occupancyOf(stay1))[0]?.room_id).toBe(r1);
      expect((await occupancyOf(stay2))[0]?.room_id).toBe(r2);
    }
  });

  it('a reshape committed between the owner check and the insert → OccupancyOwnerMismatchError', async () => {
    const room = await newRoom(H);
    const stayId = await withTenant(H.tenantId, (tx) =>
      newStay(tx, H, room, '2031-07-10', '2031-07-12'),
    );
    let reshaped!: () => void;
    let commitA!: () => void;
    const reshapedSignal = new Promise<void>((r) => (reshaped = r));
    const commitGate = new Promise<void>((r) => (commitA = r));
    // A: desloca a estadia e segura a transação aberta.
    const a = withTenant(
      H.tenantId,
      async (tx) => {
        await reshape(
          tx,
          { tenantId: H.tenantId, stayId },
          { roomId: room, startDate: d('2031-07-11'), endDate: d('2031-07-13') },
        );
        reshaped();
        await commitGate;
      },
      wide,
    );
    await reshapedSignal;
    // B: ainda vê as datas antigas (A não confirmou), passa na conferência e espera A.
    const b = withTenant(
      H.tenantId,
      (tx) =>
        occupy(tx, {
          tenantId: H.tenantId,
          roomId: room,
          startDate: d('2031-07-10'),
          endDate: d('2031-07-12'),
          kind: 'STAY',
          stayId,
        }),
      wide,
    );
    await new Promise((r) => setTimeout(r, 200));
    commitA();
    await a;
    await expect(b).rejects.toBeInstanceOf(OccupancyOwnerMismatchError);
  });

  it('concurrent deactivate vs occupy: never an active future stay on an inactive room', async () => {
    const today = todayIn('America/Sao_Paulo', new Date());
    for (let round = 0; round < 5; round++) {
      const room = await newRoom(H);
      const [deactivate, booking] = await Promise.allSettled([
        updateRoom(H.headers, H.slug, { id: room, active: false }),
        book(H, room, addDays(today, 30 + round), addDays(today, 32 + round), wide),
      ]);
      if (deactivate.status === 'rejected') {
        expect(deactivate.reason).toBeInstanceOf(RoomHasFutureStaysError);
      }
      if (booking.status === 'rejected') expect(booking.reason).toBeInstanceOf(RoomInactiveError);
      // Exatamente um dos dois vence.
      expect([deactivate.status, booking.status].sort()).toEqual(['fulfilled', 'rejected']);
      const { rows } = await owner.query<{ active: boolean; n: number }>(
        `select r.active, (select count(*)::int from room_occupancy o
                            where o.room_id = r.id and o.active and o.kind = 'STAY') as n
           from room r where r.id = $1`,
        [room],
      );
      expect(rows[0]!.active && rows[0]!.n === 1 ? 'booked' : 'deactivated').toBe(
        booking.status === 'fulfilled' ? 'booked' : 'deactivated',
      );
      expect(!rows[0]!.active && rows[0]!.n > 0).toBe(false);
    }
  });
});

describe('release', () => {
  it('release frees room for a new occupy', async () => {
    const room = await newRoom(H);
    const stayId = await book(H, room, '2030-10-10', '2030-10-13');
    await withTenant(H.tenantId, (tx) => release(tx, { tenantId: H.tenantId, stayId }));
    expect((await occupancyOf(stayId))[0]?.active).toBe(false);
    await expect(book(H, room, '2030-10-10', '2030-10-13')).resolves.toBeDefined();
  });

  it('occupy again after release reactivates the same row; conflict keeps it inactive', async () => {
    const room = await newRoom(H);
    const stayId = await book(H, room, '2030-11-10', '2030-11-13');
    const reoccupy = () =>
      withTenant(H.tenantId, (tx) =>
        occupy(tx, {
          tenantId: H.tenantId,
          roomId: room,
          startDate: d('2030-11-10'),
          endDate: d('2030-11-13'),
          kind: 'STAY',
          stayId,
        }),
      );
    await withTenant(H.tenantId, (tx) => release(tx, { tenantId: H.tenantId, stayId }));
    await reoccupy();
    expect(await occupancyOf(stayId)).toEqual([
      { room_id: room, start: '2030-11-10', end: '2030-11-13', active: true },
    ]);

    await withTenant(H.tenantId, (tx) => release(tx, { tenantId: H.tenantId, stayId }));
    await book(H, room, '2030-11-12', '2030-11-14');
    await expect(reoccupy()).rejects.toBeInstanceOf(RoomUnavailableError);
    expect((await occupancyOf(stayId))[0]?.active).toBe(false);
  });

  it('release of an unknown occupancy → NotFoundError', async () => {
    await expect(
      withTenant(H.tenantId, (tx) => release(tx, { tenantId: H.tenantId, stayId: randomUUID() })),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('availability', () => {
  it('findAvailableRooms excludes occupied and inactive rooms', async () => {
    const h = await hotel('avail');
    const free = await newRoom(h);
    const busy = await newRoom(h);
    const inactive = await newRoom(h, { active: false });
    const blocked = await newRoom(h);
    const released = await newRoom(h);
    await book(h, busy, '2030-11-11', '2030-11-12');
    const releasedStay = await book(h, released, '2030-11-10', '2030-11-13');
    await withTenant(h.tenantId, (tx) =>
      release(tx, { tenantId: h.tenantId, stayId: releasedStay }),
    );
    await withTenant(h.tenantId, async (tx) => {
      const block = await tx.block.create({
        data: {
          tenantId: h.tenantId,
          roomId: blocked,
          kind: 'MAINTENANCE',
          startDate: new Date('2030-11-12T00:00:00Z'),
          endDate: new Date('2030-11-20T00:00:00Z'),
        },
        select: { id: true },
      });
      await occupy(tx, {
        tenantId: h.tenantId,
        roomId: blocked,
        startDate: d('2030-11-12'),
        endDate: d('2030-11-20'),
        kind: 'BLOCK',
        blockId: block.id,
      });
    });

    const rooms = await withTenant(h.tenantId, (tx) =>
      findAvailableRooms(tx, {
        tenantId: h.tenantId,
        startDate: d('2030-11-10'),
        endDate: d('2030-11-13'),
      }),
    );
    const ids = rooms.map((r) => r.roomId);
    expect(ids).toContain(free);
    expect(ids).toContain(released);
    expect(ids).not.toContain(busy);
    expect(ids).not.toContain(inactive);
    expect(ids).not.toContain(blocked);
    expect(rooms.find((r) => r.roomId === free)).toMatchObject({ roomTypeId: h.roomTypeId });
    expect(typeof rooms[0]?.name).toBe('string');
  });

  it('adjacent stays (checkout day = checkin day) do not make the room unavailable', async () => {
    const h = await hotel('adjacent');
    const room = await newRoom(h);
    await book(h, room, '2030-12-08', '2030-12-10');
    await book(h, room, '2030-12-13', '2030-12-15');
    const rooms = await withTenant(h.tenantId, (tx) =>
      findAvailableRooms(tx, {
        tenantId: h.tenantId,
        startDate: d('2030-12-10'),
        endDate: d('2030-12-13'),
      }),
    );
    expect(rooms.map((r) => r.roomId)).toEqual([room]);
    // Um dia a mais em qualquer ponta já colide.
    for (const [start, end] of [
      ['2030-12-09', '2030-12-13'],
      ['2030-12-10', '2030-12-14'],
    ] as const) {
      const busy = await withTenant(h.tenantId, (tx) =>
        findAvailableRooms(tx, { tenantId: h.tenantId, startDate: d(start), endDate: d(end) }),
      );
      expect(busy).toEqual([]);
    }
  });

  it('findAvailableRooms filters by room type and only sees its own tenant', async () => {
    const h = await hotel('avail-type');
    const other = await hotel('avail-type-other');
    const roomA = await newRoom(h);
    const secondType = await createRoomType(h.headers, h.slug, {
      name: 'Luxo',
      baseOccupancy: 2,
      maxOccupancy: 2,
      basePrice: 40000,
    });
    const roomB = await newRoom(h, { roomTypeId: secondType.id });
    await newRoom(other);
    const range = { startDate: d('2031-01-10'), endDate: d('2031-01-12') };
    const all = await withTenant(h.tenantId, (tx) =>
      findAvailableRooms(tx, { tenantId: h.tenantId, ...range }),
    );
    expect(all.map((r) => r.roomId).sort()).toEqual([roomA, roomB].sort());
    const luxo = await withTenant(h.tenantId, (tx) =>
      findAvailableRooms(tx, { tenantId: h.tenantId, roomTypeId: secondType.id, ...range }),
    );
    expect(luxo.map((r) => r.roomId)).toEqual([roomB]);
  });

  it('findAvailableRooms rejects an empty or reversed range', async () => {
    for (const [start, end] of [
      ['2031-02-10', '2031-02-10'],
      ['2031-02-10', '2031-02-09'],
    ] as const) {
      await expect(
        withTenant(H.tenantId, (tx) =>
          findAvailableRooms(tx, { tenantId: H.tenantId, startDate: d(start), endDate: d(end) }),
        ),
      ).rejects.toBeInstanceOf(ZodError);
    }
  });

  it('listAvailableRooms needs reservations.write', async () => {
    const h = await hotel('list');
    const room = await newRoom(h);
    await expect(
      listAvailableRooms(h.headers, h.slug, {
        startDate: '2031-03-10',
        endDate: '2031-03-12',
      }),
    ).resolves.toEqual([expect.objectContaining({ roomId: room })]);

    const email = `occ-list-hk-${randomUUID().slice(0, 6)}@example.com`;
    const res = await getAuth().api.signUpEmail({
      body: { name: 'Camareira', email, password: PASSWORD },
    });
    await owner.query(
      `insert into member (id, organization_id, user_id, role, created_at)
       values (gen_random_uuid(), $1, $2, 'housekeeping', now())`,
      [h.tenantId, res.user.id],
    );
    const hk = await signInHeaders(email, PASSWORD);
    await expect(
      listAvailableRooms(hk, h.slug, { startDate: '2031-03-10', endDate: '2031-03-12' }),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe('deactivating a room (Review Focus 4)', () => {
  it('deactivating a room with a future stay → RoomHasFutureStaysError; with only past stays → ok', async () => {
    const h = await hotel('deactivate');
    const today = todayIn('America/Sao_Paulo', new Date());

    const future = await newRoom(h);
    await book(h, future, addDays(today, 5), addDays(today, 7));
    await expect(
      updateRoom(h.headers, h.slug, { id: future, active: false }),
    ).rejects.toBeInstanceOf(RoomHasFutureStaysError);
    const { rows } = await owner.query('select active from room where id = $1', [future]);
    expect(rows[0].active).toBe(true);

    // Hóspede ainda na casa (sai amanhã) também conta.
    const inHouse = await newRoom(h);
    await book(h, inHouse, addDays(today, -1), addDays(today, 1));
    await expect(
      updateRoom(h.headers, h.slug, { id: inHouse, active: false }),
    ).rejects.toBeInstanceOf(RoomHasFutureStaysError);

    const past = await newRoom(h);
    await book(h, past, addDays(today, -10), addDays(today, -7));
    await expect(
      updateRoom(h.headers, h.slug, { id: past, active: false }),
    ).resolves.toBeUndefined();
  });

  it('a stay checking out today counts as past (end_date == today → guest leaves today)', async () => {
    const h = await hotel('checkout-today');
    const today = todayIn('America/Sao_Paulo', new Date());
    const room = await newRoom(h);
    await book(h, room, addDays(today, -2), today);
    await expect(
      updateRoom(h.headers, h.slug, { id: room, active: false }),
    ).resolves.toBeUndefined();
  });

  it('released future stays and future blocks do not prevent deactivation', async () => {
    const h = await hotel('deactivate-released');
    const today = todayIn('America/Sao_Paulo', new Date());
    const room = await newRoom(h);
    const stayId = await book(h, room, addDays(today, 3), addDays(today, 5));
    await withTenant(h.tenantId, (tx) => release(tx, { tenantId: h.tenantId, stayId }));
    await withTenant(h.tenantId, async (tx) => {
      const block = await tx.block.create({
        data: {
          tenantId: h.tenantId,
          roomId: room,
          kind: 'MAINTENANCE',
          startDate: new Date(`${addDays(today, 10)}T00:00:00Z`),
          endDate: new Date(`${addDays(today, 12)}T00:00:00Z`),
        },
        select: { id: true },
      });
      await occupy(tx, {
        tenantId: h.tenantId,
        roomId: room,
        startDate: addDays(today, 10),
        endDate: addDays(today, 12),
        kind: 'BLOCK',
        blockId: block.id,
      });
    });
    await expect(
      updateRoom(h.headers, h.slug, { id: room, active: false }),
    ).resolves.toBeUndefined();
  });

  it('renaming a room with future stays is still allowed', async () => {
    const h = await hotel('rename');
    const today = todayIn('America/Sao_Paulo', new Date());
    const room = await newRoom(h);
    await book(h, room, addDays(today, 5), addDays(today, 7));
    await expect(
      updateRoom(h.headers, h.slug, { id: room, name: 'Novo nome' }),
    ).resolves.toBeUndefined();
    await expect(
      updateRoom(h.headers, h.slug, { id: room, active: true }),
    ).resolves.toBeUndefined();
  });
});

describe('changing a room type (final review I1)', () => {
  async function otherType(h: Hotel) {
    return (
      await createRoomType(h.headers, h.slug, {
        name: `Luxo ${randomUUID().slice(0, 4)}`,
        baseOccupancy: 2,
        maxOccupancy: 3,
        basePrice: 40000,
      })
    ).id;
  }

  async function roomTypeOf(roomId: string) {
    const { rows } = await owner.query<{ room_type_id: string; active: boolean }>(
      'select room_type_id, active from room where id = $1',
      [roomId],
    );
    return rows[0];
  }

  it('retyping a room with a future stay is refused with a type-change message; nothing changes', async () => {
    const h = await hotel('retype-future');
    const today = todayIn('America/Sao_Paulo', new Date());
    const luxo = await otherType(h);
    const room = await newRoom(h);
    await book(h, room, addDays(today, 5), addDays(today, 7));

    const error = await updateRoom(h.headers, h.slug, {
      id: room,
      roomTypeId: luxo,
      name: 'Renomeado',
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RoomHasFutureStaysError);
    expect((error as RoomHasFutureStaysError).reason).toBe('RETYPE');
    expect((error as Error).message).toBe(
      'Este quarto tem reservas futuras. Mova ou cancele antes de mudar o tipo.',
    );
    expect(await roomTypeOf(room)).toEqual({ room_type_id: h.roomTypeId, active: true });
    const { rows } = await owner.query('select name from room where id = $1', [room]);
    expect(rows[0].name).not.toBe('Renomeado');
  });

  it('deactivation keeps its own message (reason DEACTIVATE)', async () => {
    const h = await hotel('deactivate-msg');
    const today = todayIn('America/Sao_Paulo', new Date());
    const room = await newRoom(h);
    await book(h, room, addDays(today, 5), addDays(today, 7));
    const error = await updateRoom(h.headers, h.slug, { id: room, active: false }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(RoomHasFutureStaysError);
    expect((error as RoomHasFutureStaysError).reason).toBe('DEACTIVATE');
  });

  it('retyping a room with only past stays (checkout today or earlier) succeeds', async () => {
    const h = await hotel('retype-past');
    const today = todayIn('America/Sao_Paulo', new Date());
    const luxo = await otherType(h);
    const room = await newRoom(h);
    await book(h, room, addDays(today, -10), addDays(today, -7));
    await book(h, room, addDays(today, -2), today);
    await expect(
      updateRoom(h.headers, h.slug, { id: room, roomTypeId: luxo }),
    ).resolves.toBeUndefined();
    expect((await roomTypeOf(room))?.room_type_id).toBe(luxo);
  });

  it('setting the same type on a room with a future stay is a no-op type and succeeds', async () => {
    const h = await hotel('retype-same');
    const today = todayIn('America/Sao_Paulo', new Date());
    const room = await newRoom(h);
    await book(h, room, addDays(today, 5), addDays(today, 7));
    await expect(
      updateRoom(h.headers, h.slug, { id: room, roomTypeId: h.roomTypeId, name: 'Mesmo tipo' }),
    ).resolves.toBeUndefined();
    expect((await roomTypeOf(room))?.room_type_id).toBe(h.roomTypeId);
  });
});
