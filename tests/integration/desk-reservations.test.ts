import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ZodError } from 'zod';

import { createRoomType } from '@/modules/inventory/inventory';
import { CANCELLATION_TEMPLATES, createPriceRule, createRatePlan } from '@/modules/rates/rates';
import { InvalidStayError } from '@/modules/rates/quote';
import { cancelReservation, moveStay, previewMove } from '@/modules/reservations/change';
import {
  ReservationCodeExhaustedError,
  createDeskReservation,
  type DeskReservationInput,
} from '@/modules/reservations/desk';
import { RoomInactiveError, RoomUnavailableError } from '@/modules/reservations/occupancy';
import {
  InvalidTransitionError,
  MinStayError,
  RatePlanInactiveError,
} from '@/modules/reservations/shared';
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
    acceptTerms: true,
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

describe('createDeskReservation (achados da revisão da Tarefa 9)', () => {
  it('inactive rate plan → RatePlanInactiveError, nothing persisted', async () => {
    const h = await hotel('planoff');
    const room = await newRoom(h);
    await owner.query('update rate_plan set active = false where id = $1', [h.ratePlanId]);
    const before = await counts(h.tenantId);
    const err = await createDeskReservation(h.headers, h.slug, {
      guest,
      stays: [stay(h, room, '2033-01-05', '2033-01-07')],
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RatePlanInactiveError);
    expect((err as Error).message).toMatch(/desativad/);
    expect(await counts(h.tenantId)).toEqual(before);
  });

  it("blank phone and email ('' or spaces) book with null contact", async () => {
    const h = await hotel('blank');
    const [r1, r2] = [await newRoom(h), await newRoom(h)];
    for (const [room, blank] of [
      [r1, ''],
      [r2, '   '],
    ] as const) {
      const { reservationId } = await createDeskReservation(h.headers, h.slug, {
        guest: { name: 'Sem contato', phone: blank, email: blank },
        stays: [stay(h, room, '2033-01-05', '2033-01-06')],
      });
      const { rows } = await owner.query(
        `select g.phone, g.email from reservation r join guest g on g.id = r.guest_id
          where r.id = $1`,
        [reservationId],
      );
      expect(rows[0]).toEqual({ phone: null, email: null });
    }
    // E-mail com espaços em volta é aparado antes da validação.
    const { reservationId } = await createDeskReservation(h.headers, h.slug, {
      guest: { name: 'Aparado', email: '  ana@example.com ' },
      stays: [stay(h, r1, '2033-01-10', '2033-01-11')],
    });
    const { rows } = await owner.query(
      'select g.email from reservation r join guest g on g.id = r.guest_id where r.id = $1',
      [reservationId],
    );
    expect(rows[0]).toEqual({ email: 'ana@example.com' });
  });
});

async function book(
  h: Hotel,
  roomId: string,
  checkIn: string,
  checkOut: string,
  extra: Partial<DeskReservationInput['stays'][number]> = {},
): Promise<{ reservationId: string; stayId: string }> {
  const { reservationId } = await createDeskReservation(h.headers, h.slug, {
    guest,
    stays: [stay(h, roomId, checkIn, checkOut, extra)],
  });
  const { rows } = await owner.query<{ id: string }>(
    'select id from stay where reservation_id = $1',
    [reservationId],
  );
  return { reservationId, stayId: rows[0]!.id };
}

/** Estadia, ocupação e reserva numa linha só: "nada mudou" compara isto inteiro. */
async function stayState(stayId: string) {
  const { rows } = await owner.query(
    `select s.room_id, s.rate_plan_id, s.check_in::text as check_in,
            s.check_out::text as check_out, s.total, s.price_breakdown,
            o.room_id as o_room, o.start_date::text as o_start, o.end_date::text as o_end,
            o.active, r.total as r_total, r.status, r.policy_snapshot
       from stay s
       join room_occupancy o on o.stay_id = s.id
       join reservation r on r.id = s.reservation_id
      where s.id = $1`,
    [stayId],
  );
  return rows[0];
}

async function auditCount(tenantId: string): Promise<number> {
  const { rows } = await owner.query<{ n: number }>(
    'select count(*)::int as n from audit_log where tenant_id = $1',
    [tenantId],
  );
  return rows[0]!.n;
}

async function auditOf(tenantId: string, action: string, entityId: string) {
  const { rows } = await owner.query(
    `select actor_user_id, entity, metadata from audit_log
      where tenant_id = $1 and action = $2 and entity_id = $3`,
    [tenantId, action, entityId],
  );
  return rows;
}

async function otherType(h: Hotel, name: string, basePrice: number, maxOccupancy = 4) {
  const type = await createRoomType(h.headers, h.slug, {
    name,
    baseOccupancy: 2,
    maxOccupancy,
    basePrice,
  });
  const { rows } = await owner.query<{ id: string }>(
    'select id from rate_plan where room_type_id = $1',
    [type.id],
  );
  const roomId = (await createRoomAsOwner(owner, h.tenantId, type.id)).id;
  return { typeId: type.id, planId: rows[0]!.id, roomId };
}

describe('moveStay / previewMove', () => {
  it('prices the move using the room type committed by a concurrent update', async () => {
    const h = await hotel('concurrent-retype');
    const origin = await newRoom(h);
    const destination = await newRoom(h);
    const suite = await otherType(h, 'Suíte', 40000);
    const { stayId } = await book(h, origin, '2033-01-10', '2033-01-12');
    const updater = new pg.Client(ownerUrl());
    await updater.connect();
    try {
      await updater.query('begin');
      // O inventário usa o mesmo lock para trocar o tipo. Segura a troca sem commit
      // até o PostgreSQL indicar que moveStay está esperando por esta transação.
      await updater.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `room_occupancy:${destination}`,
      ]);
      await updater.query('update room set room_type_id = $1 where id = $2', [
        suite.typeId,
        destination,
      ]);
      const { rows: backend } = await updater.query<{ pid: number }>(
        'select pg_backend_pid() as pid',
      );
      const { pid } = backend[0]!;
      const move = moveStay(h.headers, h.slug, {
        stayId,
        roomId: destination,
        checkIn: '2033-01-10',
        checkOut: '2033-01-12',
      });
      // Registra o handler antes de esperar pelo lock, inclusive se moveStay falhar cedo.
      const outcome = Promise.allSettled([move]);
      try {
        await expect
          .poll(
            async () => {
              const { rows } = await owner.query<{ waiting: boolean }>(
                `select exists (
                 select 1 from pg_stat_activity
                 where wait_event = 'advisory' and $1 = any(pg_blocking_pids(pid))
               ) as waiting`,
                [pid],
              );
              return rows[0]!.waiting;
            },
            { timeout: 2500 },
          )
          .toBe(true);
        await updater.query('commit');
      } finally {
        await updater.query('rollback');
        await outcome;
      }
      await move;
    } finally {
      await updater.end();
    }

    expect(await stayState(stayId)).toMatchObject({
      room_id: destination,
      rate_plan_id: suite.planId,
      total: 80000,
      r_total: 80000,
    });
  });

  it('shorten stay by one night on same room succeeds and lowers total', async () => {
    const h = await hotel('shorten');
    const room = await newRoom(h);
    const { reservationId, stayId } = await book(h, room, '2033-01-10', '2033-01-13');
    expect((await stayState(stayId)).total).toBe(75000);

    await moveStay(h.headers, h.slug, {
      stayId,
      roomId: room,
      checkIn: '2033-01-10',
      checkOut: '2033-01-12',
    });
    const after = await stayState(stayId);
    expect(after).toMatchObject({
      room_id: room,
      check_in: '2033-01-10',
      check_out: '2033-01-12',
      total: 50000,
      r_total: 50000,
      o_room: room,
      o_start: '2033-01-10',
      o_end: '2033-01-12',
      active: true,
    });
    expect(after.price_breakdown).toHaveLength(2);

    const audit = await auditOf(h.tenantId, 'reservation.moved', reservationId);
    expect(audit).toHaveLength(1);
    expect(audit[0].actor_user_id).toBeTruthy();
    expect(audit[0].metadata).toMatchObject({
      stayId,
      before: {
        roomId: room,
        checkIn: '2033-01-10',
        checkOut: '2033-01-13',
        ratePlanId: h.ratePlanId,
        total: 75000,
        reservationTotal: 75000,
      },
      after: {
        roomId: room,
        checkIn: '2033-01-10',
        checkOut: '2033-01-12',
        ratePlanId: h.ratePlanId,
        total: 50000,
        reservationTotal: 50000,
      },
    });
  });

  it('shift stay by one day overlapping its own nights succeeds (Review Focus 2), then extend', async () => {
    const h = await hotel('shift');
    const room = await newRoom(h);
    const { stayId } = await book(h, room, '2033-01-10', '2033-01-13');
    await moveStay(h.headers, h.slug, {
      stayId,
      roomId: room,
      checkIn: '2033-01-11',
      checkOut: '2033-01-14',
    });
    expect(await stayState(stayId)).toMatchObject({
      check_in: '2033-01-11',
      check_out: '2033-01-14',
      total: 75000,
      o_start: '2033-01-11',
      o_end: '2033-01-14',
    });
    // Estender uma noite.
    await moveStay(h.headers, h.slug, {
      stayId,
      roomId: room,
      checkIn: '2033-01-11',
      checkOut: '2033-01-15',
    });
    expect(await stayState(stayId)).toMatchObject({ total: 100000, r_total: 100000 });
  });

  it('move onto occupied room → RoomUnavailableError, nothing changed', async () => {
    const h = await hotel('occupied');
    const [a, b] = [await newRoom(h), await newRoom(h)];
    const inactive = await newRoom(h, false);
    const { stayId } = await book(h, a, '2033-01-10', '2033-01-13');
    await book(h, b, '2033-01-11', '2033-01-12');
    const before = await stayState(stayId);
    const beforeCounts = await counts(h.tenantId);
    const beforeAudit = await auditCount(h.tenantId);

    const err = await moveStay(h.headers, h.slug, {
      stayId,
      roomId: b,
      checkIn: '2033-01-10',
      checkOut: '2033-01-13',
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RoomUnavailableError);
    await expect(
      moveStay(h.headers, h.slug, {
        stayId,
        roomId: inactive,
        checkIn: '2033-01-10',
        checkOut: '2033-01-12',
      }),
    ).rejects.toBeInstanceOf(RoomInactiveError);

    expect(await stayState(stayId)).toEqual(before);
    expect(await counts(h.tenantId)).toEqual(beforeCounts);
    expect(await auditCount(h.tenantId)).toBe(beforeAudit);
  });

  it('previewMove reports diff and availability without writing', async () => {
    const h = await hotel('preview');
    const [a, b] = [await newRoom(h), await newRoom(h)];
    const inactive = await newRoom(h, false);
    const { stayId } = await book(h, a, '2033-01-10', '2033-01-13');
    await book(h, b, '2033-01-12', '2033-01-14');
    const before = await stayState(stayId);
    const beforeCounts = await counts(h.tenantId);
    const beforeAudit = await auditCount(h.tenantId);
    const preview = (roomId: string, checkIn: string, checkOut: string) =>
      previewMove(h.headers, h.slug, { stayId, roomId, checkIn, checkOut });

    expect(await preview(a, '2033-01-10', '2033-01-12')).toEqual({
      oldTotal: 75000,
      newTotal: 50000,
      diff: -25000,
      available: true,
    });
    // Sobre as próprias noites: a própria ocupação não conta como conflito.
    expect(await preview(a, '2033-01-11', '2033-01-14')).toEqual({
      oldTotal: 75000,
      newTotal: 75000,
      diff: 0,
      available: true,
    });
    expect(await preview(b, '2033-01-10', '2033-01-13')).toMatchObject({ available: false });
    // Meio-aberto: b está ocupado de 12 a 14; sair no dia 12 não conflita.
    expect(await preview(b, '2033-01-10', '2033-01-12')).toMatchObject({ available: true });
    expect(await preview(inactive, '2033-01-10', '2033-01-12')).toMatchObject({
      available: false,
    });

    expect(await stayState(stayId)).toEqual(before);
    expect(await counts(h.tenantId)).toEqual(beforeCounts);
    expect(await auditCount(h.tenantId)).toBe(beforeAudit);
  });

  it('move to a different room type reprices and switches to its oldest active plan', async () => {
    const h = await hotel('retype');
    const room = await newRoom(h);
    const suite = await otherType(h, 'Suíte', 40000);
    // Plano mais novo da suíte: não é o escolhido quando o plano não é informado.
    await createRatePlan(h.headers, h.slug, {
      roomTypeId: suite.typeId,
      name: 'Suíte promo',
      discountPct: 50,
      cancellationPolicy: CANCELLATION_TEMPLATES.NON_REFUNDABLE,
    });
    const { reservationId, stayId } = await book(h, room, '2033-02-10', '2033-02-12');
    const before = await stayState(stayId);

    const target = { stayId, roomId: suite.roomId, checkIn: '2033-02-10', checkOut: '2033-02-12' };
    expect(await previewMove(h.headers, h.slug, target)).toEqual({
      oldTotal: 50000,
      newTotal: 80000,
      diff: 30000,
      available: true,
    });
    await moveStay(h.headers, h.slug, target);
    const after = await stayState(stayId);
    expect(after).toMatchObject({
      room_id: suite.roomId,
      rate_plan_id: suite.planId,
      total: 80000,
      r_total: 80000,
      o_room: suite.roomId,
    });
    // A política foi acordada na reserva: mover não a troca.
    expect(after.policy_snapshot).toEqual(before.policy_snapshot);
    const audit = await auditOf(h.tenantId, 'reservation.moved', reservationId);
    expect(audit[0].metadata).toMatchObject({
      before: { ratePlanId: h.ratePlanId, roomId: room, total: 50000 },
      after: { ratePlanId: suite.planId, roomId: suite.roomId, total: 80000 },
    });
  });

  it('rate plan on move: keeps same-type plan, honours an explicit one, refuses bad ones', async () => {
    const h = await hotel('plan');
    const [a, b] = [await newRoom(h), await newRoom(h)];
    const promo = await createRatePlan(h.headers, h.slug, {
      roomTypeId: h.roomTypeId,
      name: 'Promo',
      discountPct: 10,
      cancellationPolicy: CANCELLATION_TEMPLATES.FLEXIBLE,
    });
    const { stayId } = await book(h, a, '2033-03-01', '2033-03-03', { ratePlanId: promo.id });
    // Mesmo tipo, plano omitido: mantém o Promo.
    await moveStay(h.headers, h.slug, {
      stayId,
      roomId: b,
      checkIn: '2033-03-01',
      checkOut: '2033-03-03',
    });
    expect(await stayState(stayId)).toMatchObject({
      room_id: b,
      rate_plan_id: promo.id,
      total: 45000,
    });
    // Plano informado do mesmo tipo: troca.
    await moveStay(h.headers, h.slug, {
      stayId,
      roomId: b,
      checkIn: '2033-03-01',
      checkOut: '2033-03-03',
      ratePlanId: h.ratePlanId,
    });
    expect(await stayState(stayId)).toMatchObject({ rate_plan_id: h.ratePlanId, total: 50000 });

    const suite = await otherType(h, 'Suíte', 40000);
    const before = await stayState(stayId);
    const toSuite = { stayId, roomId: suite.roomId, checkIn: '2033-03-01', checkOut: '2033-03-03' };
    // Plano de outro tipo de quarto.
    await expect(
      moveStay(h.headers, h.slug, { ...toSuite, ratePlanId: h.ratePlanId }),
    ).rejects.toBeInstanceOf(NotFoundError);
    // Plano do tipo certo, mas desativado.
    await owner.query('update rate_plan set active = false where id = $1', [suite.planId]);
    await expect(
      moveStay(h.headers, h.slug, { ...toSuite, ratePlanId: suite.planId }),
    ).rejects.toBeInstanceOf(RatePlanInactiveError);
    // Tipo de destino sem plano ativo.
    await expect(moveStay(h.headers, h.slug, toSuite)).rejects.toBeInstanceOf(NotFoundError);
    await expect(previewMove(h.headers, h.slug, toSuite)).rejects.toBeInstanceOf(NotFoundError);
    expect(await stayState(stayId)).toEqual(before);
  });

  it('reservation total is the sum of all its stays after a move', async () => {
    const h = await hotel('sum');
    const [r1, r2] = [await newRoom(h), await newRoom(h)];
    const { reservationId } = await createDeskReservation(h.headers, h.slug, {
      guest,
      stays: [stay(h, r1, '2033-04-01', '2033-04-03'), stay(h, r2, '2033-04-01', '2033-04-03')],
    });
    const { rows } = await owner.query<{ id: string }>(
      'select id from stay where reservation_id = $1 and room_id = $2',
      [reservationId, r1],
    );
    const stayId = rows[0]!.id;
    await moveStay(h.headers, h.slug, {
      stayId,
      roomId: r1,
      checkIn: '2033-04-01',
      checkOut: '2033-04-02',
    });
    expect(await stayState(stayId)).toMatchObject({ total: 25000, r_total: 75000 });
  });

  it('move refused by min stay or capacity under current rules, nothing changed', async () => {
    const h = await hotel('moverules');
    const room = await newRoom(h);
    await createPriceRule(h.headers, h.slug, {
      roomTypeId: h.roomTypeId,
      kind: 'DATE_OVERRIDE',
      name: 'Carnaval',
      startDate: '2033-02-25',
      endDate: '2033-03-01',
      amount: 60000,
      minStay: 3,
    });
    const { stayId } = await book(h, room, '2033-02-20', '2033-02-22', { adults: 3 });
    const before = await stayState(stayId);
    const toCarnival = { stayId, roomId: room, checkIn: '2033-02-25', checkOut: '2033-02-27' };
    const err = await moveStay(h.headers, h.slug, toCarnival).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MinStayError);
    expect(err).toMatchObject({ minStay: 3 });
    await expect(previewMove(h.headers, h.slug, toCarnival)).rejects.toBeInstanceOf(MinStayError);

    // Tipo com no máximo 2 hóspedes: a estadia tem 3 adultos.
    const small = await otherType(h, 'Single', 20000, 2);
    await expect(
      moveStay(h.headers, h.slug, {
        stayId,
        roomId: small.roomId,
        checkIn: '2033-02-20',
        checkOut: '2033-02-22',
      }),
    ).rejects.toBeInstanceOf(InvalidStayError);
    expect(await stayState(stayId)).toEqual(before);
  });

  it('cannot move a CANCELLED reservation (nor CHECKED_IN); PENDING can move', async () => {
    const h = await hotel('nomove');
    const room = await newRoom(h);
    const { reservationId, stayId } = await book(h, room, '2033-05-01', '2033-05-03');
    const target = { stayId, roomId: room, checkIn: '2033-05-01', checkOut: '2033-05-02' };

    await owner.query(`update reservation set status = 'PENDING' where id = $1`, [reservationId]);
    await moveStay(h.headers, h.slug, target);
    expect((await stayState(stayId)).total).toBe(25000);

    await owner.query(`update reservation set status = 'CHECKED_IN' where id = $1`, [
      reservationId,
    ]);
    await expect(
      moveStay(h.headers, h.slug, { ...target, checkOut: '2033-05-03' }),
    ).rejects.toBeInstanceOf(InvalidTransitionError);

    await owner.query(`update reservation set status = 'CONFIRMED' where id = $1`, [reservationId]);
    await cancelReservation(h.headers, h.slug, { reservationId });
    const before = await stayState(stayId);
    const err = await moveStay(h.headers, h.slug, { ...target, checkOut: '2033-05-03' }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(InvalidTransitionError);
    expect((err as Error).message).toMatch(/cancelada/i);
    expect(await stayState(stayId)).toEqual(before);
  });

  it('shorter move keeps deposit_amount ≤ total: FULL clamps, PENDING recomputes, longer keeps', async () => {
    const h = await hotel('deposit');
    const deposit = async (id: string) =>
      (
        await owner.query<{ total: number; deposit_amount: number }>(
          'select total, deposit_amount from reservation where id = $1',
          [id],
        )
      ).rows[0];

    // Sinal FULL (= total de 3 noites) e a estadia encurta para 1 noite: o sinal acompanha.
    const [roomA, roomB, roomC] = [await newRoom(h), await newRoom(h), await newRoom(h)];
    const full = await book(h, roomA, '2033-07-01', '2033-07-04');
    await owner.query('update reservation set deposit_amount = total where id = $1', [
      full.reservationId,
    ]);
    await moveStay(h.headers, h.slug, {
      stayId: full.stayId,
      roomId: roomA,
      checkIn: '2033-07-01',
      checkOut: '2033-07-02',
    });
    expect(await deposit(full.reservationId)).toEqual({ total: 25000, deposit_amount: 25000 });

    // PENDING: o sinal é recalculado pela política do hotel (PCT 30) sobre o novo total.
    const pend = await book(h, roomB, '2033-07-01', '2033-07-04');
    await owner.query(`update reservation set status = 'PENDING' where id = $1`, [
      pend.reservationId,
    ]);
    await moveStay(h.headers, h.slug, {
      stayId: pend.stayId,
      roomId: roomB,
      checkIn: '2033-07-01',
      checkOut: '2033-07-02',
    });
    expect(await deposit(pend.reservationId)).toEqual({ total: 25000, deposit_amount: 7500 });

    // CONFIRMED que cresce: o sinal combinado não muda.
    const grow = await book(h, roomC, '2033-07-01', '2033-07-02');
    await moveStay(h.headers, h.slug, {
      stayId: grow.stayId,
      roomId: roomC,
      checkIn: '2033-07-01',
      checkOut: '2033-07-04',
    });
    expect(await deposit(grow.reservationId)).toEqual({ total: 75000, deposit_amount: 7500 });
  });

  it('stay, room or reservation of another hotel → NotFoundError', async () => {
    const h1 = await hotel('t1');
    const h2 = await hotel('t2');
    const [room1, room2] = [await newRoom(h1), await newRoom(h2)];
    const one = await book(h1, room1, '2033-06-01', '2033-06-03');
    const two = await book(h2, room2, '2033-06-01', '2033-06-03');
    const before = await stayState(one.stayId);

    const foreignStay = {
      stayId: one.stayId,
      roomId: room2,
      checkIn: '2033-06-01',
      checkOut: '2033-06-02',
    };
    await expect(previewMove(h2.headers, h2.slug, foreignStay)).rejects.toBeInstanceOf(
      NotFoundError,
    );
    await expect(moveStay(h2.headers, h2.slug, foreignStay)).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      cancelReservation(h2.headers, h2.slug, { reservationId: one.reservationId }),
    ).rejects.toBeInstanceOf(NotFoundError);
    // Estadia própria para um quarto de outro hotel.
    const foreignRoom = {
      stayId: two.stayId,
      roomId: room1,
      checkIn: '2033-06-05',
      checkOut: '2033-06-06',
    };
    await expect(previewMove(h2.headers, h2.slug, foreignRoom)).rejects.toBeInstanceOf(
      NotFoundError,
    );
    await expect(moveStay(h2.headers, h2.slug, foreignRoom)).rejects.toBeInstanceOf(NotFoundError);
    // Estadia que não existe.
    await expect(
      previewMove(h2.headers, h2.slug, { ...foreignRoom, stayId: randomUUID(), roomId: room2 }),
    ).rejects.toBeInstanceOf(NotFoundError);

    expect(await stayState(one.stayId)).toEqual(before);
  });

  it('housekeeping → ForbiddenError; invalid input → ZodError', async () => {
    const h = await hotel('movehk');
    const room = await newRoom(h);
    const { reservationId, stayId } = await book(h, room, '2033-07-01', '2033-07-03');
    const hk = await housekeeper(h);
    const target = { stayId, roomId: room, checkIn: '2033-07-01', checkOut: '2033-07-02' };
    await expect(previewMove(hk, h.slug, target)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(moveStay(hk, h.slug, target)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(cancelReservation(hk, h.slug, { reservationId })).rejects.toBeInstanceOf(
      ForbiddenError,
    );

    const bad = [
      { ...target, checkOut: '2033-07-01' },
      { ...target, checkIn: '2033-02-30' },
      { ...target, stayId: 'nao-uuid' },
      { ...target, ratePlanId: 'nao-uuid' },
    ];
    for (const input of bad) {
      await expect(previewMove(h.headers, h.slug, input)).rejects.toBeInstanceOf(ZodError);
      await expect(moveStay(h.headers, h.slug, input)).rejects.toBeInstanceOf(ZodError);
    }
    await expect(
      cancelReservation(h.headers, h.slug, { reservationId: 'nao-uuid' }),
    ).rejects.toBeInstanceOf(ZodError);
  });
});

describe('cancelReservation', () => {
  it('cancel frees occupancy so another reservation can take the room', async () => {
    const h = await hotel('cancel');
    const [a, b] = [await newRoom(h), await newRoom(h)];
    const { reservationId } = await createDeskReservation(h.headers, h.slug, {
      guest,
      stays: [stay(h, a, '2033-08-01', '2033-08-04'), stay(h, b, '2033-08-01', '2033-08-04')],
    });
    await cancelReservation(h.headers, h.slug, { reservationId, reason: '  Hóspede desistiu ' });

    const { rows: res } = await owner.query(
      'select status, cancelled_at from reservation where id = $1',
      [reservationId],
    );
    expect(res[0].status).toBe('CANCELLED');
    expect(res[0].cancelled_at).toBeInstanceOf(Date);
    const { rows: occ } = await owner.query(
      `select o.active from room_occupancy o join stay s on s.id = o.stay_id
        where s.reservation_id = $1`,
      [reservationId],
    );
    expect(occ).toEqual([{ active: false }, { active: false }]);

    const audit = await auditOf(h.tenantId, 'reservation.cancelled', reservationId);
    expect(audit).toHaveLength(1);
    expect(audit[0].metadata).toMatchObject({ reason: 'Hóspede desistiu' });
    expect(audit[0].actor_user_id).toBeTruthy();

    await expect(
      createDeskReservation(h.headers, h.slug, {
        guest,
        stays: [stay(h, a, '2033-08-01', '2033-08-04'), stay(h, b, '2033-08-02', '2033-08-03')],
      }),
    ).resolves.toMatchObject({ code: expect.any(String) });
  });

  it('cancel twice → InvalidTransitionError; also from other final states', async () => {
    const h = await hotel('twice');
    const room = await newRoom(h);
    const { reservationId } = await book(h, room, '2033-09-01', '2033-09-03');
    await cancelReservation(h.headers, h.slug, { reservationId });
    const err = await cancelReservation(h.headers, h.slug, { reservationId }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(InvalidTransitionError);
    expect(err).toMatchObject({ from: 'CANCELLED', to: 'CANCELLED' });
    expect(await auditOf(h.tenantId, 'reservation.cancelled', reservationId)).toHaveLength(1);

    for (const status of ['CHECKED_IN', 'CHECKED_OUT', 'NO_SHOW', 'EXPIRED']) {
      const r = await book(h, await newRoom(h), '2033-09-01', '2033-09-03');
      await owner.query('update reservation set status = $2 where id = $1', [
        r.reservationId,
        status,
      ]);
      await expect(
        cancelReservation(h.headers, h.slug, { reservationId: r.reservationId }),
      ).rejects.toBeInstanceOf(InvalidTransitionError);
      expect((await stayState(r.stayId)).active).toBe(true);
    }

    const pending = await book(h, await newRoom(h), '2033-09-01', '2033-09-03');
    await owner.query(`update reservation set status = 'PENDING' where id = $1`, [
      pending.reservationId,
    ]);
    await cancelReservation(h.headers, h.slug, { reservationId: pending.reservationId });
    expect(await stayState(pending.stayId)).toMatchObject({ status: 'CANCELLED', active: false });
  });

  it('two concurrent cancels: one wins, the other gets InvalidTransitionError', async () => {
    const h = await hotel('race');
    const room = await newRoom(h);
    const { reservationId } = await book(h, room, '2033-10-01', '2033-10-03');
    const results = await Promise.allSettled([
      cancelReservation(h.headers, h.slug, { reservationId }),
      cancelReservation(h.headers, h.slug, { reservationId }),
    ]);
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toBeInstanceOf(InvalidTransitionError);
    expect(await auditOf(h.tenantId, 'reservation.cancelled', reservationId)).toHaveLength(1);
  });
});

describe('moveStay / previewMove (achados da revisão da Tarefa 10)', () => {
  it('previewMove on a non-changeable reservation (CANCELLED, CHECKED_IN) → available: false', async () => {
    const h = await hotel('pv-final');
    const room = await newRoom(h);
    const { reservationId, stayId } = await book(h, room, '2033-08-01', '2033-08-03');
    const target = { stayId, roomId: room, checkIn: '2033-08-01', checkOut: '2033-08-02' };
    expect(await previewMove(h.headers, h.slug, target)).toMatchObject({ available: true });

    await owner.query(`update reservation set status = 'CHECKED_IN' where id = $1`, [
      reservationId,
    ]);
    expect(await previewMove(h.headers, h.slug, target)).toMatchObject({ available: false });

    await owner.query(`update reservation set status = 'CONFIRMED' where id = $1`, [reservationId]);
    await cancelReservation(h.headers, h.slug, { reservationId });
    expect(await previewMove(h.headers, h.slug, target)).toMatchObject({ available: false });
  });

  it('move to same room, dates and plan is a no-op: no reprice, no audit, no write', async () => {
    const h = await hotel('noop');
    const room = await newRoom(h);
    const { stayId } = await book(h, room, '2033-08-10', '2033-08-12');
    // Regra nova depois da reserva: um reprice mudaria o total de 50000 para 2 × 60000.
    await createPriceRule(h.headers, h.slug, {
      roomTypeId: h.roomTypeId,
      kind: 'SEASON',
      name: 'Alta noop',
      startDate: '2033-08-01',
      endDate: '2033-08-31',
      amount: 60000,
    });
    // xmin muda a cada UPDATE da linha: prova que nada foi regravado, nem com o mesmo valor.
    const versions = async () =>
      (
        await owner.query(
          `select s.xmin::text as s, r.xmin::text as r, o.xmin::text as o
             from stay s
             join reservation r on r.id = s.reservation_id
             join room_occupancy o on o.stay_id = s.id
            where s.id = $1`,
          [stayId],
        )
      ).rows[0];
    const before = await stayState(stayId);
    const beforeVersions = await versions();
    const beforeCounts = await counts(h.tenantId);
    const beforeAudit = await auditCount(h.tenantId);
    const same = { stayId, roomId: room, checkIn: '2033-08-10', checkOut: '2033-08-12' };

    expect(await previewMove(h.headers, h.slug, same)).toEqual({
      oldTotal: 50000,
      newTotal: 50000,
      diff: 0,
      available: true,
    });
    await moveStay(h.headers, h.slug, same);
    await moveStay(h.headers, h.slug, { ...same, ratePlanId: h.ratePlanId });

    expect(await stayState(stayId)).toEqual(before);
    expect((await stayState(stayId)).total).toBe(50000);
    expect(await versions()).toEqual(beforeVersions);
    expect(await counts(h.tenantId)).toEqual(beforeCounts);
    expect(await auditCount(h.tenantId)).toBe(beforeAudit);
  });
});
