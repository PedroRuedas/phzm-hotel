import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ZodError } from 'zod';

import { createRoomType } from '@/modules/inventory/inventory';
import { CANCELLATION_TEMPLATES, createPriceRule, createRatePlan } from '@/modules/rates/rates';
import { InvalidStayError } from '@/modules/rates/quote';
import {
  MinStayError,
  ReservationCodeExhaustedError,
  createDeskReservation,
  type DeskReservationInput,
} from '@/modules/reservations/desk';
import { RoomInactiveError, RoomUnavailableError } from '@/modules/reservations/occupancy';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { ForbiddenError, NotFoundError } from '@/server/auth/errors';
import { db } from '@/server/db/client';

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

// Slugs `hotel-desk-*` com sufixo aleatório: o banco de teste é compartilhado.
async function hotel(tag: string): Promise<Hotel> {
  const suffix = `desk-${tag}-${randomUUID().slice(0, 6)}`;
  const email = `${suffix}@example.com`;
  const slug = `hotel-${suffix}`;
  const reg = await registerHotel({
    ownerName: 'Maria Souza',
    email,
    password: PASSWORD,
    hotelName: `Hotel ${suffix}`,
    slug,
  });
  const headers = await signInHeaders(email, PASSWORD);
  // basePrice 25000, 2 base, até 3, adulto extra 5000.
  const type = await createRoomType(headers, slug, {
    name: 'Standard',
    baseOccupancy: 2,
    maxOccupancy: 3,
    basePrice: 25000,
    extraAdultPrice: 5000,
  });
  const { rows } = await owner.query<{ id: string }>(
    'select id from rate_plan where room_type_id = $1',
    [type.id],
  );
  return { tenantId: reg.tenantId, slug, headers, roomTypeId: type.id, ratePlanId: rows[0]!.id };
}

async function newRoom(h: Hotel, active = true): Promise<string> {
  return (await createRoomAsOwner(owner, h.tenantId, h.roomTypeId, { active })).id;
}

function stay(
  h: Hotel,
  roomId: string,
  checkIn: string,
  checkOut: string,
  extra: Partial<DeskReservationInput['stays'][number]> = {},
): DeskReservationInput['stays'][number] {
  return { roomId, ratePlanId: h.ratePlanId, checkIn, checkOut, adults: 2, children: 0, ...extra };
}

const guest = { name: 'João da Silva', phone: '+5511987654321', email: 'joao@example.com' };

async function counts(tenantId: string) {
  const { rows } = await owner.query<Record<string, number>>(
    `select
       (select count(*)::int from reservation where tenant_id = $1) as reservation,
       (select count(*)::int from stay where tenant_id = $1) as stay,
       (select count(*)::int from guest where tenant_id = $1) as guest,
       (select count(*)::int from room_occupancy where tenant_id = $1) as occupancy`,
    [tenantId],
  );
  return rows[0]!;
}

async function housekeeper(h: Hotel): Promise<Headers> {
  const email = `desk-hk-${randomUUID().slice(0, 6)}@example.com`;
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

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  await owner.end();
  await db.$disconnect();
});

describe('createDeskReservation', () => {
  it('creates reservation, stays, occupancies; total = sum of quotes', async () => {
    const h = await hotel('ok');
    const [r1, r2] = [await newRoom(h), await newRoom(h)];
    const { reservationId, code } = await createDeskReservation(h.headers, h.slug, {
      guest,
      notes: 'Chega tarde',
      stays: [
        // 2 noites, 2 adultos: 2 × 25000.
        stay(h, r1, '2032-03-02', '2032-03-04'),
        // 3 noites, 3 adultos: 3 × (25000 + 5000).
        stay(h, r2, '2032-03-02', '2032-03-05', { adults: 3 }),
      ],
    });
    expect(code).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/);

    const { rows: res } = await owner.query(
      `select r.code, r.channel, r.status, r.total, r.policy_snapshot, r.notes,
              r.created_by_user_id, g.name, g.phone, g.email
         from reservation r join guest g on g.id = r.guest_id where r.id = $1`,
      [reservationId],
    );
    expect(res[0]).toMatchObject({
      code,
      channel: 'DESK',
      status: 'CONFIRMED',
      total: 50000 + 90000,
      policy_snapshot: CANCELLATION_TEMPLATES.FLEXIBLE,
      notes: 'Chega tarde',
      name: 'João da Silva',
      phone: '+5511987654321',
      email: 'joao@example.com',
    });
    expect(res[0].created_by_user_id).toBeTruthy();

    const { rows: stays } = await owner.query(
      `select s.id, s.room_id, s.check_in::text as check_in, s.check_out::text as check_out,
              s.adults, s.total, s.price_breakdown,
              o.active, o.start_date::text as o_start, o.end_date::text as o_end
         from stay s join room_occupancy o on o.stay_id = s.id
        where s.reservation_id = $1 order by s.total`,
      [reservationId],
    );
    expect(stays).toHaveLength(2);
    expect(stays[0]).toMatchObject({
      room_id: r1,
      check_in: '2032-03-02',
      check_out: '2032-03-04',
      total: 50000,
      active: true,
      o_start: '2032-03-02',
      o_end: '2032-03-04',
    });
    expect(stays[0].price_breakdown).toEqual([
      { date: '2032-03-02', base: 25000, extras: 0, discount: 0, total: 25000, ruleId: null },
      { date: '2032-03-03', base: 25000, extras: 0, discount: 0, total: 25000, ruleId: null },
    ]);
    expect(stays[1]).toMatchObject({ room_id: r2, adults: 3, total: 90000, active: true });
    expect(stays[1].price_breakdown).toHaveLength(3);
  });

  it('policySnapshot comes from the first stay plan', async () => {
    const h = await hotel('policy');
    const strict = await createRatePlan(h.headers, h.slug, {
      roomTypeId: h.roomTypeId,
      name: 'Não reembolsável',
      discountPct: 10,
      cancellationPolicy: CANCELLATION_TEMPLATES.NON_REFUNDABLE,
    });
    const [r1, r2] = [await newRoom(h), await newRoom(h)];
    const { reservationId } = await createDeskReservation(h.headers, h.slug, {
      guest: { name: 'Ana' },
      stays: [
        stay(h, r1, '2032-04-01', '2032-04-02', { ratePlanId: strict.id }),
        stay(h, r2, '2032-04-01', '2032-04-02'),
      ],
    });
    const { rows } = await owner.query(
      'select total, policy_snapshot from reservation where id = $1',
      [reservationId],
    );
    // 25000 com 10% de desconto + 25000 cheio.
    expect(rows[0]).toEqual({
      total: 22500 + 25000,
      policy_snapshot: CANCELLATION_TEMPLATES.NON_REFUNDABLE,
    });
  });

  it('group with one unavailable room → RoomUnavailableError and nothing persisted', async () => {
    const h = await hotel('group');
    const [free, taken] = [await newRoom(h), await newRoom(h)];
    await createDeskReservation(h.headers, h.slug, {
      guest: { name: 'Primeiro' },
      stays: [stay(h, taken, '2032-05-10', '2032-05-13')],
    });
    const before = await counts(h.tenantId);
    const err = await createDeskReservation(h.headers, h.slug, {
      guest: { name: 'Grupo' },
      stays: [
        stay(h, free, '2032-05-10', '2032-05-12'),
        stay(h, taken, '2032-05-11', '2032-05-12'),
      ],
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RoomUnavailableError);
    expect(err).toMatchObject({ roomId: taken });
    expect(await counts(h.tenantId)).toEqual(before);
  });

  it('double submit same room/dates → second fails with RoomUnavailableError (Review Focus 3)', async () => {
    const h = await hotel('double');
    const room = await newRoom(h);
    const input = { guest, stays: [stay(h, room, '2032-06-01', '2032-06-03')] };
    const results = await Promise.allSettled([
      createDeskReservation(h.headers, h.slug, input),
      createDeskReservation(h.headers, h.slug, input),
    ]);
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toBeInstanceOf(RoomUnavailableError);
    expect((rejected[0]!.reason as Error).message).toBe('Quarto ocupado nessas datas.');

    // E em sequência (o segundo clique chega depois do primeiro confirmar).
    await expect(createDeskReservation(h.headers, h.slug, input)).rejects.toThrow(
      'Quarto ocupado nessas datas.',
    );
    expect((await counts(h.tenantId)).reservation).toBe(1);
  });

  it('two groups locking the same rooms in opposite order never deadlock', async () => {
    const h = await hotel('order');
    for (let round = 0; round < 5; round++) {
      const [a, b] = [await newRoom(h), await newRoom(h)];
      const start = `2032-07-${String(round * 3 + 1).padStart(2, '0')}`;
      const end = `2032-07-${String(round * 3 + 3).padStart(2, '0')}`;
      const results = await Promise.allSettled([
        createDeskReservation(h.headers, h.slug, {
          guest: { name: 'AB' },
          stays: [stay(h, a, start, end), stay(h, b, start, end)],
        }),
        createDeskReservation(h.headers, h.slug, {
          guest: { name: 'BA' },
          stays: [stay(h, b, start, end), stay(h, a, start, end)],
        }),
      ]);
      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(rejected).toHaveLength(1);
      expect(rejected[0]!.reason).toBeInstanceOf(RoomUnavailableError);
    }
  });

  it('two stays of the same group overlapping on one room → RoomUnavailableError, nothing persisted', async () => {
    const h = await hotel('self');
    const room = await newRoom(h);
    const before = await counts(h.tenantId);
    await expect(
      createDeskReservation(h.headers, h.slug, {
        guest: { name: 'Repetido' },
        stays: [
          stay(h, room, '2032-08-01', '2032-08-04'),
          stay(h, room, '2032-08-03', '2032-08-05'),
        ],
      }),
    ).rejects.toBeInstanceOf(RoomUnavailableError);
    expect(await counts(h.tenantId)).toEqual(before);

    // Encadeadas (sai e entra no mesmo dia) no mesmo quarto: ok.
    await expect(
      createDeskReservation(h.headers, h.slug, {
        guest: { name: 'Encadeado' },
        stays: [
          stay(h, room, '2032-08-01', '2032-08-03'),
          stay(h, room, '2032-08-03', '2032-08-05'),
        ],
      }),
    ).resolves.toMatchObject({ code: expect.any(String) });
  });

  it('changing price rule after booking keeps stored total and priceBreakdown (Review Focus 5)', async () => {
    const h = await hotel('snapshot');
    const room = await newRoom(h);
    const { reservationId } = await createDeskReservation(h.headers, h.slug, {
      guest,
      stays: [stay(h, room, '2032-09-14', '2032-09-16')],
    });
    const snapshot = async () =>
      (
        await owner.query(
          `select r.total as r_total, s.total as s_total, s.price_breakdown
             from reservation r join stay s on s.reservation_id = r.id where r.id = $1`,
          [reservationId],
        )
      ).rows[0];
    const before = await snapshot();
    expect(before.r_total).toBe(50000);

    await createPriceRule(h.headers, h.slug, {
      roomTypeId: h.roomTypeId,
      kind: 'SEASON',
      name: 'Alta',
      startDate: '2032-09-01',
      endDate: '2032-09-30',
      amount: 99900,
    });
    await owner.query('update room_type set base_price = 77700 where id = $1', [h.roomTypeId]);

    expect(await snapshot()).toEqual(before);
  });

  it('minStay violated → MinStayError(3), nothing persisted', async () => {
    const h = await hotel('minstay');
    const room = await newRoom(h);
    await createPriceRule(h.headers, h.slug, {
      roomTypeId: h.roomTypeId,
      kind: 'DATE_OVERRIDE',
      name: 'Réveillon',
      startDate: '2032-12-30',
      endDate: '2033-01-01',
      amount: 60000,
      minStay: 3,
    });
    const before = await counts(h.tenantId);
    const err = await createDeskReservation(h.headers, h.slug, {
      guest,
      stays: [stay(h, room, '2032-12-31', '2033-01-02')],
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MinStayError);
    expect(err).toMatchObject({ minStay: 3 });
    expect((err as Error).message).toMatch(/3 noites/);
    expect(await counts(h.tenantId)).toEqual(before);
  });

  it('inactive room, plan of another room type, over capacity → refused, nothing persisted', async () => {
    const h = await hotel('refuse');
    const ok = await newRoom(h);
    const inactive = await newRoom(h, false);
    const otherType = await createRoomType(h.headers, h.slug, {
      name: 'Suíte',
      baseOccupancy: 2,
      maxOccupancy: 4,
      basePrice: 40000,
    });
    const { rows } = await owner.query<{ id: string }>(
      'select id from rate_plan where room_type_id = $1',
      [otherType.id],
    );
    const before = await counts(h.tenantId);
    const group = (second: DeskReservationInput['stays'][number]) =>
      createDeskReservation(h.headers, h.slug, {
        guest,
        stays: [stay(h, ok, '2032-10-01', '2032-10-03'), second],
      });

    await expect(group(stay(h, inactive, '2032-10-01', '2032-10-03'))).rejects.toBeInstanceOf(
      RoomInactiveError,
    );
    await expect(
      group(stay(h, await newRoom(h), '2032-10-01', '2032-10-03', { ratePlanId: rows[0]!.id })),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      group(stay(h, await newRoom(h), '2032-10-01', '2032-10-03', { adults: 3, children: 1 })),
    ).rejects.toBeInstanceOf(InvalidStayError);
    // Quarto que não existe no hotel.
    await expect(group(stay(h, randomUUID(), '2032-10-01', '2032-10-03'))).rejects.toBeInstanceOf(
      NotFoundError,
    );
    expect(await counts(h.tenantId)).toEqual(before);
  });

  it('rejects invalid input with ZodError', async () => {
    const h = await hotel('zod');
    const room = await newRoom(h);
    const s = stay(h, room, '2032-11-01', '2032-11-02');
    const bad: unknown[] = [
      { guest, stays: [] },
      { guest, stays: Array.from({ length: 11 }, () => s) },
      { guest: { name: '' }, stays: [s] },
      { guest: { name: 'X', phone: '11987654321' }, stays: [s] },
      { guest: { name: 'X', email: 'nao-e-email' }, stays: [s] },
      { guest, stays: [{ ...s, checkOut: '2032-11-01' }] },
      { guest, stays: [{ ...s, checkIn: '2032-02-30' }] },
      { guest, stays: [{ ...s, adults: 0 }] },
      { guest, stays: [{ ...s, children: -1 }] },
      { guest, stays: [{ ...s, adults: 1.5 }] },
      { guest, stays: [{ ...s, roomId: 'nao-uuid' }] },
    ];
    for (const input of bad) {
      await expect(
        createDeskReservation(h.headers, h.slug, input as DeskReservationInput),
      ).rejects.toBeInstanceOf(ZodError);
    }
    expect((await counts(h.tenantId)).reservation).toBe(0);
  });

  it('housekeeping role → ForbiddenError', async () => {
    const h = await hotel('hk');
    const room = await newRoom(h);
    const hk = await housekeeper(h);
    await expect(
      createDeskReservation(hk, h.slug, {
        guest,
        stays: [stay(h, room, '2032-11-10', '2032-11-11')],
      }),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('audit reservation.created with code in metadata', async () => {
    const h = await hotel('audit');
    const room = await newRoom(h);
    const { reservationId, code } = await createDeskReservation(h.headers, h.slug, {
      guest,
      stays: [stay(h, room, '2032-11-20', '2032-11-22')],
    });
    const { rows } = await owner.query(
      `select actor_user_id, entity, metadata from audit_log
        where tenant_id = $1 and action = 'reservation.created' and entity_id = $2`,
      [h.tenantId, reservationId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ entity: 'reservation', metadata: { code, total: 50000 } });
    expect(rows[0].actor_user_id).toBeTruthy();
  });

  it('code collision: retries with a new code; gives up with a friendly error', async () => {
    const h = await hotel('code');
    const [r1, r2, r3] = [await newRoom(h), await newRoom(h), await newRoom(h)];
    await createDeskReservation(
      h.headers,
      h.slug,
      { guest, stays: [stay(h, r1, '2032-12-01', '2032-12-02')] },
      { generateCode: () => 'AAAAAA' },
    );

    const queue = ['AAAAAA', 'BBBBBB'];
    const calls: string[] = [];
    const { code } = await createDeskReservation(
      h.headers,
      h.slug,
      { guest, stays: [stay(h, r2, '2032-12-01', '2032-12-02')] },
      {
        generateCode: () => {
          const next = queue.shift()!;
          calls.push(next);
          return next;
        },
      },
    );
    expect(calls).toEqual(['AAAAAA', 'BBBBBB']);
    expect(code).toBe('BBBBBB');
    // A tentativa que colidiu não deixou rastro.
    const after = await counts(h.tenantId);
    expect(after).toMatchObject({ reservation: 2, stay: 2, guest: 2, occupancy: 2 });

    let attempts = 0;
    await expect(
      createDeskReservation(
        h.headers,
        h.slug,
        { guest, stays: [stay(h, r3, '2032-12-01', '2032-12-02')] },
        {
          generateCode: () => {
            attempts++;
            return 'AAAAAA';
          },
        },
      ),
    ).rejects.toBeInstanceOf(ReservationCodeExhaustedError);
    // 1 tentativa + 3 novas.
    expect(attempts).toBe(4);
    expect(await counts(h.tenantId)).toEqual(after);
  });
});
