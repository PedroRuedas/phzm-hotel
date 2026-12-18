import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ZodError } from 'zod';

import { parseLocalDate } from '@/lib/dates';
import { createRoomType } from '@/modules/inventory/inventory';
import { createBlock } from '@/modules/reservations/blocks';
import { cancelReservation } from '@/modules/reservations/change';
import { createDeskReservation } from '@/modules/reservations/desk';
import { getMapView, loadMapView } from '@/modules/reservations/map-view';
import { recordDeskPayment } from '@/modules/reservations/payments';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { ForbiddenError } from '@/server/auth/errors';
import { db } from '@/server/db/client';
import { withTenant } from '@/server/db/tenant';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner } from '../setup/factories';

const PASSWORD = 'senha-super-segura';
let owner: pg.Client;

interface Hotel {
  tenantId: string;
  slug: string;
  headers: Headers;
  roomTypeId: string;
  ratePlanId: string;
}

// Slugs `hotel-map-*` com sufixo aleatório: o banco de teste é compartilhado.
async function hotel(tag: string): Promise<Hotel> {
  const suffix = `map-${tag}-${randomUUID().slice(0, 6)}`;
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
  return { tenantId: reg.tenantId, slug, headers, roomTypeId: type.id, ratePlanId: rows[0]!.id };
}

async function newRoom(
  h: Hotel,
  overrides: {
    name?: string;
    floor?: string;
    active?: boolean;
    sortOrder?: number;
    roomTypeId?: string;
  } = {},
): Promise<string> {
  const { roomTypeId, ...rest } = overrides;
  return (await createRoomAsOwner(owner, h.tenantId, roomTypeId ?? h.roomTypeId, rest)).id;
}

function book(h: Hotel, roomId: string, checkIn: string, checkOut: string, name = 'João da Silva') {
  return createDeskReservation(h.headers, h.slug, {
    guest: { name },
    stays: [{ roomId, ratePlanId: h.ratePlanId, checkIn, checkOut, adults: 2, children: 0 }],
  });
}

async function housekeeper(h: Hotel): Promise<Headers> {
  const email = `map-hk-${randomUUID().slice(0, 6)}@example.com`;
  const res = await getAuth().api.signUpEmail({
    body: { name: 'Camareira', email, password: PASSWORD },
  });
  await owner.query(
    `insert into member (id, organization_id, user_id, role, created_at)
     values (gen_random_uuid(), $1, $2, 'housekeeping', now())`,
    [h.tenantId, res.user.id],
  );
  return signInHeaders(email, PASSWORD);
}

const day = parseLocalDate;

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  await owner.end();
  await db.$disconnect();
});

describe('getMapView', () => {
  it('today is computed in hotel timezone', async () => {
    const h = await hotel('tz');
    // 01:30 UTC de 02/12 ainda é 01/12 em São Paulo (UTC-3).
    const view = await getMapView(
      h.headers,
      h.slug,
      { days: 14 },
      { now: () => new Date('2026-12-02T01:30:00Z') },
    );
    expect(view.today).toBe('2026-12-01');
    expect(view.from).toBe('2026-12-01');
    expect(view.days).toHaveLength(14);
    expect(view.days[0]).toBe('2026-12-01');
    expect(view.days[13]).toBe('2026-12-14');
  });

  it('uses the given from and lists every date of the window', async () => {
    const h = await hotel('from');
    const view = await getMapView(h.headers, h.slug, { from: day('2036-02-20'), days: 30 });
    expect(view.from).toBe('2036-02-20');
    expect(view.days).toHaveLength(30);
    expect(view.days[9]).toBe('2036-02-29'); // 2036 é bissexto
    expect(view.days[29]).toBe('2036-03-20');
  });

  it('days must be 14 or 30, from must be a date', async () => {
    const h = await hotel('days');
    await expect(getMapView(h.headers, h.slug, { days: 7 as never })).rejects.toBeInstanceOf(
      ZodError,
    );
    await expect(
      getMapView(h.headers, h.slug, { from: 'nope' as never, days: 14 }),
    ).rejects.toBeInstanceOf(ZodError);
  });

  it('bar starting before window is included and keeps its real startDate', async () => {
    const h = await hotel('before');
    const roomId = await newRoom(h);
    const { reservationId, code } = await book(h, roomId, '2036-04-08', '2036-04-14', 'Ana Lima');
    const view = await getMapView(h.headers, h.slug, { from: day('2036-04-10'), days: 14 });
    expect(view.bars).toHaveLength(1);
    expect(view.bars[0]).toMatchObject({
      roomId,
      startDate: '2036-04-08',
      endDate: '2036-04-14',
      kind: 'STAY',
      reservation: {
        id: reservationId,
        code,
        guestName: 'Ana Lima',
        status: 'CONFIRMED',
        channel: 'DESK',
        balance: 150000,
      },
    });
    // O mapa move a estadia (não a reserva): a barra traz o id dela.
    const { rows } = await owner.query<{ id: string }>(
      'select id from stay where reservation_id = $1',
      [reservationId],
    );
    expect(view.bars[0]!.reservation!.stayId).toBe(rows[0]!.id);
  });

  it('window is half-open: checkout on from is out, check-in on from+days is out', async () => {
    const h = await hotel('edges');
    const r1 = await newRoom(h);
    const r2 = await newRoom(h);
    const r3 = await newRoom(h);
    await book(h, r1, '2036-05-07', '2036-05-10'); // sai em `from`
    await book(h, r2, '2036-05-24', '2036-05-26'); // entra em from+14
    const inside = await book(h, r3, '2036-05-23', '2036-05-25'); // última noite da janela
    const view = await getMapView(h.headers, h.slug, { from: day('2036-05-10'), days: 14 });
    expect(view.bars.map((b) => b.reservation?.id)).toEqual([inside.reservationId]);
  });

  it('cancelled reservations are absent', async () => {
    const h = await hotel('cancel');
    const roomId = await newRoom(h);
    const { reservationId } = await book(h, roomId, '2036-06-10', '2036-06-12');
    await cancelReservation(h.headers, h.slug, { reservationId });
    const view = await getMapView(h.headers, h.slug, { from: day('2036-06-08'), days: 14 });
    expect(view.bars).toEqual([]);
  });

  it('defensively hides a CANCELLED reservation whose occupancy was left active', async () => {
    const h = await hotel('stale');
    const roomId = await newRoom(h);
    const { reservationId } = await book(h, roomId, '2036-06-10', '2036-06-12');
    await owner.query(`update reservation set status = 'CANCELLED' where id = $1`, [reservationId]);
    const view = await getMapView(h.headers, h.slug, { from: day('2036-06-08'), days: 14 });
    expect(view.bars).toEqual([]);
  });

  it('inactive rooms absent (room and its bars)', async () => {
    const h = await hotel('inactive');
    const keep = await newRoom(h, { name: 'Ativo' });
    const gone = await newRoom(h, { name: 'Inativo' });
    await book(h, gone, '2036-07-10', '2036-07-12');
    await owner.query('update room set active = false where id = $1', [gone]);
    const view = await getMapView(h.headers, h.slug, { from: day('2036-07-08'), days: 14 });
    expect(view.rooms.map((r) => r.id)).toEqual([keep]);
    expect(view.bars).toEqual([]);
  });

  it('rooms ordered by type name, sortOrder, name, with housekeepingStatus', async () => {
    const h = await hotel('order');
    const suite = await createRoomType(h.headers, h.slug, {
      name: 'Suíte',
      baseOccupancy: 2,
      maxOccupancy: 4,
      basePrice: 40000,
    });
    const s2 = await newRoom(h, { name: 'S2', roomTypeId: suite.id });
    const bz = await newRoom(h, { name: 'B-z', sortOrder: 1 });
    const ba = await newRoom(h, { name: 'B-a', sortOrder: 1 });
    const b0 = await newRoom(h, { name: 'B-0', floor: '1', sortOrder: 0 });
    await owner.query(`update room set housekeeping_status = 'DIRTY' where id = $1`, [b0]);
    const view = await getMapView(h.headers, h.slug, { from: day('2036-07-08'), days: 14 });
    expect(view.rooms.map((r) => r.id)).toEqual([b0, ba, bz, s2]);
    expect(view.rooms[0]).toMatchObject({
      roomTypeId: h.roomTypeId,
      roomTypeName: 'Standard',
      housekeepingStatus: 'DIRTY',
      floor: '1',
    });
    expect(view.rooms[3]).toMatchObject({ roomTypeName: 'Suíte', floor: null });
  });

  it('shows maintenance blocks and the balance net of payments', async () => {
    const h = await hotel('block');
    const r1 = await newRoom(h);
    const r2 = await newRoom(h);
    const { blockId } = await createBlock(h.headers, h.slug, {
      roomId: r1,
      startDate: '2036-08-10',
      endDate: '2036-08-12',
      reason: 'Pintura',
    });
    const { reservationId } = await book(h, r2, '2036-08-10', '2036-08-12');
    await recordDeskPayment(h.headers, h.slug, {
      reservationId,
      method: 'CASH',
      kind: 'DEPOSIT',
      amount: 20000,
    });
    const view = await getMapView(h.headers, h.slug, { from: day('2036-08-08'), days: 14 });
    const block = view.bars.find((b) => b.kind === 'BLOCK');
    expect(block).toMatchObject({
      roomId: r1,
      startDate: '2036-08-10',
      endDate: '2036-08-12',
      block: { id: blockId, kind: 'MAINTENANCE', reason: 'Pintura' },
    });
    expect(block?.reservation).toBeUndefined();
    const stay = view.bars.find((b) => b.kind === 'STAY');
    expect(stay?.reservation?.balance).toBe(30000);
    // Serializável: só strings, números e objetos simples.
    expect(JSON.parse(JSON.stringify(view))).toEqual(view);
  });

  it("another hotel's rooms and bars never show up", async () => {
    const a = await hotel('iso-a');
    const b = await hotel('iso-b');
    const roomA = await newRoom(a);
    await book(a, roomA, '2036-09-10', '2036-09-12');
    const viewB = await getMapView(b.headers, b.slug, { from: day('2036-09-08'), days: 14 });
    expect(viewB.rooms).toEqual([]);
    expect(viewB.bars).toEqual([]);
    const viewA = await getMapView(a.headers, a.slug, { from: day('2036-09-08'), days: 14 });
    expect(viewA.rooms.map((r) => r.id)).toEqual([roomA]);
    expect(viewA.bars).toHaveLength(1);
  });

  it('each room carries its count of OPEN calendar conflicts', async () => {
    const h = await hotel('ical');
    const withConflicts = await newRoom(h, { name: 'A1' });
    const clean = await newRoom(h, { name: 'A2' });
    const { rows } = await owner.query<{ id: string }>(
      `insert into ical_feed (id, tenant_id, room_id, channel, url_enc, url_host, url_hash, created_by_user_id)
       values (gen_random_uuid(), $1, $2, 'BOOKING', 'x', 'admin.booking.com', $3, 'u')
       returning id`,
      [h.tenantId, withConflicts, randomUUID()],
    );
    for (const [uid, status] of [
      ['a', 'OPEN'],
      ['b', 'OPEN'],
      ['c', 'RESOLVED'],
    ] as const) {
      await owner.query(
        `insert into sync_conflict (id, tenant_id, ical_feed_id, external_uid, start_date, end_date, status)
         values (gen_random_uuid(), $1, $2, $3, '2036-10-01', '2036-10-03', $4)`,
        [h.tenantId, rows[0]!.id, uid, status],
      );
    }
    const view = await getMapView(h.headers, h.slug, { from: day('2036-09-28'), days: 14 });
    const counts = Object.fromEntries(view.rooms.map((r) => [r.id, r.calendarConflicts]));
    expect(counts).toEqual({ [withConflicts]: 2, [clean]: 0 });
  });

  it('housekeeping → ForbiddenError', async () => {
    const h = await hotel('hk');
    const hk = await housekeeper(h);
    await expect(getMapView(hk, h.slug, { days: 14 })).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('query count is constant: the same with 1 or 6 reservations', async () => {
    const h = await hotel('nplus1');
    const count = async () => {
      let n = 0;
      await withTenant(h.tenantId, async (tx) => {
        // Conta cada chamada de operação em qualquer modelo (findMany, groupBy, ...).
        const counted = new Proxy(tx, {
          get(target, prop, receiver) {
            const value = Reflect.get(target, prop, receiver) as unknown;
            if (typeof prop !== 'string' || prop.startsWith('$')) return value;
            if (!value || typeof value !== 'object') return value;
            return new Proxy(value, {
              get(model, op, r) {
                const fn = Reflect.get(model, op, r) as unknown;
                if (typeof fn !== 'function') return fn;
                return (...args: unknown[]) => {
                  n++;
                  return (fn as (...a: unknown[]) => unknown).apply(model, args);
                };
              },
            });
          },
        });
        await loadMapView(counted, h.tenantId, {
          from: day('2036-10-01'),
          days: 14,
          timezone: 'America/Sao_Paulo',
          now: new Date('2036-10-01T12:00:00Z'),
        });
      });
      return n;
    };
    const r0 = await newRoom(h);
    await book(h, r0, '2036-10-02', '2036-10-04');
    const one = await count();
    for (let i = 0; i < 5; i++) {
      const r = await newRoom(h);
      const { reservationId } = await book(h, r, '2036-10-02', '2036-10-04');
      await recordDeskPayment(h.headers, h.slug, {
        reservationId,
        method: 'CASH',
        kind: 'DEPOSIT',
        amount: 1000,
      });
    }
    const six = await count();
    expect(six).toBe(one);
    // Quartos, ocupações, pagamentos e consumos (`groupBy` de cada um, regra única de saldo).
    expect(six).toBeLessThanOrEqual(4);
  });
});
