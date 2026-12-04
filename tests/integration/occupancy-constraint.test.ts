import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { appUrl, ownerUrl } from '../setup/db';
import {
  createRoomAsOwner,
  createRoomTypeAsOwner,
  createTenantAsOwner,
  deleteTenantAsOwner,
} from '../setup/factories';

// Inserts crus pela conexão do APP (phzm_web, sem BYPASSRLS) dentro de uma transação com
// `app.tenant_id`: prova que as constraints valem para o papel real, não só para o owner.

let owner: pg.Client;
let app: pg.Client;

interface Hotel {
  id: string;
  roomTypeId: string;
  ratePlanId: string;
  guestId: string;
}

let A: Hotel;
let B: Hotel;

/** Roda `fn` pela conexão do app numa transação com `app.tenant_id` = tenantId. */
async function asTenant<T>(tenantId: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  await app.query('begin');
  try {
    await app.query(`select set_config('app.tenant_id', $1, true)`, [tenantId]);
    const result = await fn(app);
    await app.query('commit');
    return result;
  } catch (err) {
    await app.query('rollback');
    throw err;
  }
}

async function setupHotel(slug: string): Promise<Hotel> {
  const tenant = await createTenantAsOwner(owner, { slug });
  const roomType = await createRoomTypeAsOwner(owner, tenant.id);
  const ratePlanId = randomUUID();
  await owner.query(
    `insert into rate_plan (id, tenant_id, room_type_id, name, cancellation_policy)
     values ($1, $2, $3, 'Padrão', '{}'::jsonb)`,
    [ratePlanId, tenant.id, roomType.id],
  );
  const guestId = randomUUID();
  await asTenant(tenant.id, (c) =>
    c.query(`insert into guest (id, tenant_id, name) values ($1, $2, 'Hóspede')`, [
      guestId,
      tenant.id,
    ]),
  );
  return { id: tenant.id, roomTypeId: roomType.id, ratePlanId, guestId };
}

async function newRoom(h: Hotel): Promise<string> {
  return (await createRoomAsOwner(owner, h.id, h.roomTypeId)).id;
}

function insertReservation(c: pg.Client, h: Hotel, cols: { total?: number } = {}) {
  const id = randomUUID();
  return c
    .query(
      `insert into reservation (id, tenant_id, code, guest_id, channel, status, total, policy_snapshot)
       values ($1, $2, $3, $4, 'DESK', 'CONFIRMED', $5, '{}'::jsonb)`,
      [id, h.id, id.slice(0, 6).toUpperCase(), h.guestId, cols.total ?? 10000],
    )
    .then(() => id);
}

interface StayCols {
  roomId: string;
  checkIn: string;
  checkOut: string;
  adults?: number;
  children?: number;
  total?: number;
}

function insertStay(c: pg.Client, h: Hotel, reservationId: string, s: StayCols) {
  const id = randomUUID();
  return c
    .query(
      `insert into stay (id, tenant_id, reservation_id, room_id, rate_plan_id, check_in, check_out,
                         adults, children, price_breakdown, total)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, '[]'::jsonb, $10)`,
      [
        id,
        h.id,
        reservationId,
        s.roomId,
        h.ratePlanId,
        s.checkIn,
        s.checkOut,
        s.adults ?? 2,
        s.children ?? 0,
        s.total ?? 10000,
      ],
    )
    .then(() => id);
}

function insertOccupancy(
  c: pg.Client,
  h: Hotel,
  o: {
    roomId: string;
    start: string;
    end: string;
    kind?: 'STAY' | 'BLOCK';
    stayId?: string | null;
    blockId?: string | null;
    active?: boolean;
  },
) {
  return c.query(
    `insert into room_occupancy (id, tenant_id, room_id, start_date, end_date, kind, stay_id, block_id, active)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      randomUUID(),
      h.id,
      o.roomId,
      o.start,
      o.end,
      o.kind ?? 'STAY',
      o.stayId ?? null,
      o.blockId ?? null,
      o.active ?? true,
    ],
  );
}

/** Reserva + estadia + ocupação ativa (ou não) do quarto, numa transação só. */
function book(h: Hotel, roomId: string, checkIn: string, checkOut: string, active = true) {
  return asTenant(h.id, async (c) => {
    const reservationId = await insertReservation(c, h);
    const stayId = await insertStay(c, h, reservationId, { roomId, checkIn, checkOut });
    await insertOccupancy(c, h, { roomId, start: checkIn, end: checkOut, stayId, active });
    return stayId;
  });
}

function insertBlock(c: pg.Client, h: Hotel, roomId: string, start: string, end: string) {
  const id = randomUUID();
  return c
    .query(
      `insert into block (id, tenant_id, room_id, kind, start_date, end_date)
       values ($1, $2, $3, 'MAINTENANCE', $4, $5)`,
      [id, h.id, roomId, start, end],
    )
    .then(() => id);
}

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
  app = new pg.Client(appUrl());
  await app.connect();
  // Slugs `ocupacao-*`: o banco de teste é compartilhado entre os arquivos.
  A = await setupHotel(`ocupacao-a-${randomUUID().slice(0, 8)}`);
  B = await setupHotel(`ocupacao-b-${randomUUID().slice(0, 8)}`);
});

afterAll(async () => {
  await app.end();
  if (A) await deleteTenantAsOwner(owner, A.id);
  if (B) await deleteTenantAsOwner(owner, B.id);
  await owner.end();
});

describe('room_occupancy: trava anti-overbooking', () => {
  it('overlapping active occupancies on same room → 23P01', async () => {
    const room = await newRoom(A);
    await book(A, room, '2027-01-10', '2027-01-13');
    await expect(book(A, room, '2027-01-12', '2027-01-14')).rejects.toMatchObject({
      code: '23P01',
      constraint: 'no_overlap',
    });
  });

  it('adjacent stays (checkout day = checkin day) do not conflict', async () => {
    const room = await newRoom(A);
    await book(A, room, '2027-02-10', '2027-02-12');
    await expect(book(A, room, '2027-02-12', '2027-02-14')).resolves.toBeDefined();
    await expect(book(A, room, '2027-02-08', '2027-02-10')).resolves.toBeDefined();
  });

  it('inactive occupancy does not block', async () => {
    const room = await newRoom(A);
    await book(A, room, '2027-03-10', '2027-03-13', false);
    await expect(book(A, room, '2027-03-10', '2027-03-13')).resolves.toBeDefined();
  });

  it('same nights on a different room are fine', async () => {
    const room1 = await newRoom(A);
    const room2 = await newRoom(A);
    await book(A, room1, '2027-04-10', '2027-04-13');
    await expect(book(A, room2, '2027-04-10', '2027-04-13')).resolves.toBeDefined();
  });

  it('a block occupancy conflicts with a stay on the same nights', async () => {
    const room = await newRoom(A);
    await book(A, room, '2027-05-10', '2027-05-13');
    await expect(
      asTenant(A.id, async (c) => {
        const blockId = await insertBlock(c, A, room, '2027-05-12', '2027-05-15');
        await insertOccupancy(c, A, {
          roomId: room,
          start: '2027-05-12',
          end: '2027-05-15',
          kind: 'BLOCK',
          blockId,
        });
      }),
    ).rejects.toMatchObject({ code: '23P01' });
  });

  it('end_date <= start_date → check violation', async () => {
    const room = await newRoom(A);
    for (const end of ['2027-06-10', '2027-06-09']) {
      await expect(
        asTenant(A.id, async (c) => {
          const blockId = await insertBlock(c, A, room, '2027-06-10', '2027-06-11');
          await insertOccupancy(c, A, {
            roomId: room,
            start: '2027-06-10',
            end,
            kind: 'BLOCK',
            blockId,
          });
        }),
      ).rejects.toMatchObject({ code: '23514', constraint: 'occupancy_dates' });
    }
  });

  it('stay and block reject reversed or empty date ranges', async () => {
    const room = await newRoom(A);
    await expect(
      asTenant(A.id, async (c) => {
        const r = await insertReservation(c, A);
        await insertStay(c, A, r, { roomId: room, checkIn: '2027-07-10', checkOut: '2027-07-10' });
      }),
    ).rejects.toMatchObject({ code: '23514', constraint: 'stay_dates_check' });
    await expect(
      asTenant(A.id, (c) => insertBlock(c, A, room, '2027-07-10', '2027-07-09')),
    ).rejects.toMatchObject({ code: '23514', constraint: 'block_dates_check' });
  });

  it('occupancy must have exactly the owner its kind names', async () => {
    const room = await newRoom(A);
    const stayOnly = (kind: 'STAY' | 'BLOCK') =>
      asTenant(A.id, async (c) => {
        const r = await insertReservation(c, A);
        const stayId = await insertStay(c, A, r, {
          roomId: room,
          checkIn: '2027-08-10',
          checkOut: '2027-08-11',
        });
        await insertOccupancy(c, A, {
          roomId: room,
          start: '2027-08-10',
          end: '2027-08-11',
          kind,
          stayId,
        });
      });
    await expect(stayOnly('BLOCK')).rejects.toMatchObject({
      code: '23514',
      constraint: 'occupancy_one_owner',
    });
    await expect(
      asTenant(A.id, (c) =>
        insertOccupancy(c, A, { roomId: room, start: '2027-08-10', end: '2027-08-11' }),
      ),
    ).rejects.toMatchObject({ code: '23514', constraint: 'occupancy_one_owner' });
    // kind STAY com os dois donos preenchidos.
    await expect(
      asTenant(A.id, async (c) => {
        const r = await insertReservation(c, A);
        const stayId = await insertStay(c, A, r, {
          roomId: room,
          checkIn: '2027-08-20',
          checkOut: '2027-08-21',
        });
        const blockId = await insertBlock(c, A, room, '2027-08-20', '2027-08-21');
        await insertOccupancy(c, A, {
          roomId: room,
          start: '2027-08-20',
          end: '2027-08-21',
          kind: 'STAY',
          stayId,
          blockId,
        });
      }),
    ).rejects.toMatchObject({ code: '23514', constraint: 'occupancy_one_owner' });
  });

  it("pg_constraint has no_overlap of type 'x'", async () => {
    const { rows } = await owner.query<{ contype: string; def: string }>(
      `select contype, pg_get_constraintdef(oid) as def from pg_constraint
        where conname = 'no_overlap' and conrelid = 'public.room_occupancy'::regclass`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.contype).toBe('x');
    expect(rows[0]?.def).toMatch(
      /EXCLUDE USING gist \(tenant_id WITH =, room_id WITH =, daterange\(start_date, end_date, '\[\)'::text\) WITH &&\)/,
    );
    expect(rows[0]?.def).toMatch(/WHERE \(active\)/);
  });
});

describe('room_occupancy espelha a estadia ou o bloqueio', () => {
  const STAY_FK = 'room_occupancy_tenant_id_stay_id_room_id_start_date_end_da_fkey';
  const BLOCK_FK = 'room_occupancy_tenant_id_block_id_room_id_start_date_end_d_fkey';

  it('an occupancy whose room or dates differ from its stay is rejected (23503)', async () => {
    const room = await newRoom(A);
    const other = await newRoom(A);
    const attempt = (o: { roomId: string; start: string; end: string }) =>
      asTenant(A.id, async (c) => {
        const r = await insertReservation(c, A);
        const stayId = await insertStay(c, A, r, {
          roomId: room,
          checkIn: '2028-01-10',
          checkOut: '2028-01-13',
        });
        await insertOccupancy(c, A, { ...o, stayId });
      });
    await expect(
      attempt({ roomId: other, start: '2028-01-10', end: '2028-01-13' }),
    ).rejects.toMatchObject({ code: '23503', constraint: STAY_FK });
    await expect(
      attempt({ roomId: room, start: '2028-01-10', end: '2028-01-12' }),
    ).rejects.toMatchObject({ code: '23503', constraint: STAY_FK });
    await expect(
      attempt({ roomId: room, start: '2028-01-11', end: '2028-01-13' }),
    ).rejects.toMatchObject({ code: '23503', constraint: STAY_FK });
  });

  it('an occupancy whose room or dates differ from its block is rejected (23503)', async () => {
    const room = await newRoom(A);
    const other = await newRoom(A);
    const attempt = (o: { roomId: string; start: string; end: string }) =>
      asTenant(A.id, async (c) => {
        const blockId = await insertBlock(c, A, room, '2028-02-10', '2028-02-13');
        await insertOccupancy(c, A, { ...o, kind: 'BLOCK', blockId });
      });
    await expect(
      attempt({ roomId: other, start: '2028-02-10', end: '2028-02-13' }),
    ).rejects.toMatchObject({ code: '23503', constraint: BLOCK_FK });
    await expect(
      attempt({ roomId: room, start: '2028-02-10', end: '2028-02-14' }),
    ).rejects.toMatchObject({ code: '23503', constraint: BLOCK_FK });
  });

  it("UPDATE of a stay's check_out cascades to its occupancy", async () => {
    const room = await newRoom(A);
    const stayId = await book(A, room, '2028-03-10', '2028-03-12');
    await asTenant(A.id, (c) =>
      c.query(`update stay set check_out = '2028-03-15' where id = $1`, [stayId]),
    );
    const { rows } = await asTenant(A.id, (c) =>
      c.query<{ start: string; end: string }>(
        `select start_date::text as start, end_date::text as end from room_occupancy where stay_id = $1`,
        [stayId],
      ),
    );
    expect(rows).toEqual([{ start: '2028-03-10', end: '2028-03-15' }]);
  });

  it('a cascaded update that would overlap another active occupancy fails with 23P01', async () => {
    const room = await newRoom(A);
    const first = await book(A, room, '2028-04-10', '2028-04-12');
    await book(A, room, '2028-04-12', '2028-04-14');
    await expect(
      asTenant(A.id, (c) =>
        c.query(`update stay set check_out = '2028-04-13' where id = $1`, [first]),
      ),
    ).rejects.toMatchObject({ code: '23P01', constraint: 'no_overlap' });
  });

  it('a block date change cascades too', async () => {
    const room = await newRoom(A);
    const blockId = await asTenant(A.id, async (c) => {
      const id = await insertBlock(c, A, room, '2028-05-10', '2028-05-12');
      await insertOccupancy(c, A, {
        roomId: room,
        start: '2028-05-10',
        end: '2028-05-12',
        kind: 'BLOCK',
        blockId: id,
      });
      return id;
    });
    await asTenant(A.id, (c) =>
      c.query(`update block set start_date = '2028-05-09' where id = $1`, [blockId]),
    );
    const { rows } = await asTenant(A.id, (c) =>
      c.query<{ start: string }>(
        `select start_date::text as start from room_occupancy where block_id = $1`,
        [blockId],
      ),
    );
    expect(rows).toEqual([{ start: '2028-05-09' }]);
  });

  it("a direct UPDATE of an occupancy's dates is rejected", async () => {
    const room = await newRoom(A);
    const stayId = await book(A, room, '2028-06-10', '2028-06-12');
    await expect(
      asTenant(A.id, (c) =>
        c.query(`update room_occupancy set end_date = '2028-06-15' where stay_id = $1`, [stayId]),
      ),
    ).rejects.toMatchObject({ code: '23503', constraint: STAY_FK });
  });
});

describe('FKs compostas por tenant', () => {
  it("app INSERT referencing another tenant's room fails on the composite FK", async () => {
    const roomOfA = await newRoom(A);
    await expect(
      asTenant(B.id, async (c) => {
        const r = await insertReservation(c, B);
        await insertStay(c, B, r, {
          roomId: roomOfA,
          checkIn: '2027-09-10',
          checkOut: '2027-09-11',
        });
      }),
    ).rejects.toMatchObject({ code: '23503', constraint: 'stay_tenant_id_room_id_fkey' });
  });

  it("app INSERT referencing another tenant's stay fails on the occupancy FK", async () => {
    const roomOfA = await newRoom(A);
    // A estadia de A já tem ocupação: sem unique global em stay_id, o reuso dá 23503 (FK),
    // não 23505, e não revela que o id existe.
    const stayOfA = await book(A, roomOfA, '2027-10-10', '2027-10-11');
    const roomOfB = await newRoom(B);
    await expect(
      asTenant(B.id, (c) =>
        insertOccupancy(c, B, {
          roomId: roomOfB,
          start: '2027-10-10',
          end: '2027-10-11',
          stayId: stayOfA,
        }),
      ),
    ).rejects.toMatchObject({
      code: '23503',
      constraint: 'room_occupancy_tenant_id_stay_id_room_id_start_date_end_da_fkey',
    });
  });

  it("another tenant's room over its booked nights gives 23503, never 23P01", async () => {
    const roomOfA = await newRoom(A);
    await book(A, roomOfA, '2027-10-20', '2027-10-23');
    const roomOfB = await newRoom(B);
    await expect(
      asTenant(B.id, async (c) => {
        const blockId = await insertBlock(c, B, roomOfB, '2027-10-21', '2027-10-22');
        await insertOccupancy(c, B, {
          roomId: roomOfA,
          start: '2027-10-21',
          end: '2027-10-22',
          kind: 'BLOCK',
          blockId,
        });
      }),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it("app INSERT of a block on another tenant's room fails on the composite FK", async () => {
    const roomOfA = await newRoom(A);
    await expect(
      asTenant(B.id, (c) => insertBlock(c, B, roomOfA, '2027-10-25', '2027-10-26')),
    ).rejects.toMatchObject({ code: '23503', constraint: 'block_tenant_id_room_id_fkey' });
  });

  it("app INSERT of a payment for another tenant's reservation fails on the composite FK", async () => {
    const reservationOfA = await asTenant(A.id, (c) => insertReservation(c, A));
    await expect(
      asTenant(B.id, (c) =>
        c.query(
          `insert into payment (id, tenant_id, reservation_id, kind, method, amount, status)
           values ($1, $2, $3, 'DEPOSIT', 'CASH', 1000, 'APPROVED')`,
          [randomUUID(), B.id, reservationOfA],
        ),
      ),
    ).rejects.toMatchObject({ code: '23503', constraint: 'payment_tenant_id_reservation_id_fkey' });
  });

  it('provider_payment_id is unique per tenant: two tenants may hold the same id (no cross-tenant oracle)', async () => {
    const providerId = `mp-${randomUUID()}`;
    const pay = (h: Hotel) =>
      asTenant(h.id, async (c) => {
        const r = await insertReservation(c, h);
        await c.query(
          `insert into payment (id, tenant_id, reservation_id, kind, method, amount, status, provider_payment_id)
           values ($1, $2, $3, 'DEPOSIT', 'PIX_MP', 1000, 'PENDING', $4)`,
          [randomUUID(), h.id, r, providerId],
        );
      });
    await expect(pay(A)).resolves.toBeUndefined();
    // Outro hotel com o mesmo id do provedor: aceito (o unique global vazava existência).
    await expect(pay(B)).resolves.toBeUndefined();
    // No mesmo hotel continua único.
    await expect(pay(A)).rejects.toMatchObject({
      code: '23505',
      constraint: 'payment_tenant_id_provider_payment_id_key',
    });
  });
});

describe('CHECKs de valores', () => {
  it('reservation and stay totals cannot be negative', async () => {
    const room = await newRoom(A);
    await expect(
      asTenant(A.id, (c) => insertReservation(c, A, { total: -1 })),
    ).rejects.toMatchObject({ code: '23514', constraint: 'reservation_total_check' });
    await expect(
      asTenant(A.id, async (c) => {
        const r = await insertReservation(c, A);
        await insertStay(c, A, r, {
          roomId: room,
          checkIn: '2027-11-10',
          checkOut: '2027-11-11',
          total: -1,
        });
      }),
    ).rejects.toMatchObject({ code: '23514', constraint: 'stay_total_check' });
  });

  it('stay needs at least one adult and non-negative children', async () => {
    const room = await newRoom(A);
    const stay = (adults: number, children: number) =>
      asTenant(A.id, async (c) => {
        const r = await insertReservation(c, A);
        await insertStay(c, A, r, {
          roomId: room,
          checkIn: '2027-12-10',
          checkOut: '2027-12-11',
          adults,
          children,
        });
      });
    await expect(stay(0, 0)).rejects.toMatchObject({
      code: '23514',
      constraint: 'stay_adults_check',
    });
    await expect(stay(1, -1)).rejects.toMatchObject({
      code: '23514',
      constraint: 'stay_children_check',
    });
  });

  it('payment amount must be positive', async () => {
    const pay = (amount: number) =>
      asTenant(A.id, async (c) => {
        const r = await insertReservation(c, A);
        await c.query(
          `insert into payment (id, tenant_id, reservation_id, kind, method, amount, status)
           values ($1, $2, $3, 'DEPOSIT', 'CASH', $4, 'APPROVED')`,
          [randomUUID(), A.id, r, amount],
        );
      });
    await expect(pay(0)).rejects.toMatchObject({
      code: '23514',
      constraint: 'payment_amount_check',
    });
    await expect(pay(5000)).resolves.toBeUndefined();
  });
});
