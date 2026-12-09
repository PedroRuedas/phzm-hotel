import pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { searchAvailability } from '@/modules/booking/public-search';
import { PILOT, seedPilot } from '@/modules/demo/seed-pilot';
import { getPublicHotelView } from '@/modules/public-hotel/public-hotel';
import { db } from '@/server/db/client';

import { ownerUrl } from '../setup/db';
import {
  createRoomAsOwner,
  createRoomTypeAsOwner,
  createTenantAsOwner,
  deleteTenantAsOwner,
  deleteTenantBySlugAsOwner,
} from '../setup/factories';

const today = '2026-12-08';
const tomorrow = '2026-12-09';
const search = { checkIn: today, checkOut: tomorrow, guests: 3 };
const password = 'senha-piloto-segura';
let owner: pg.Client;
let other: { id: string; slug: string };

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
  other = await createTenantAsOwner(owner);
});

afterAll(async () => {
  await deleteTenantBySlugAsOwner(owner, PILOT.slug);
  await deleteTenantAsOwner(owner, other.id);
  for (const table of ['session', 'account']) {
    await owner.query(
      `delete from ${table} where user_id in (select id from "user" where email = $1)`,
      [PILOT.email],
    );
  }
  await owner.query('delete from "user" where email = $1', [PILOT.email]);
  await owner.end();
  await db.$disconnect();
});

it('projeta somente inventário público via phzm_web e respeita a janela e o isolamento', async () => {
  const options = { ...PILOT, password, now: new Date(`${today}T15:00:00Z`) };
  expect(await seedPilot(owner, options)).toMatchObject({ created: true, brandChanged: true });
  expect(await seedPilot(owner, options)).toMatchObject({ created: false, brandChanged: false });

  const [connection] = await db.$queryRaw<{ role: string }[]>`select current_user as role`;
  expect(connection?.role).toBe('phzm_web');
  const bareRows = await db.room.findMany();
  expect(bareRows).toEqual([]);

  const { id: typeId } = await createRoomTypeAsOwner(owner, other.id, {
    name: 'Tipo de outro hotel',
  });
  await createRoomAsOwner(owner, other.id, typeId, { name: '02', floor: '1' });
  await createRoomAsOwner(owner, other.id, typeId, { name: 'Interno', active: false });

  const view = (await getPublicHotelView(PILOT.slug, search))!;
  expect(view.rooms).toHaveLength(48);
  expect(view.rooms.filter((room) => !room.available)).toHaveLength(7);
  expect(view.rooms.find((room) => room.number === '02')).toMatchObject({
    available: false,
    total: 31000,
  });
  // A planta leva o id do quarto (do próprio hotel) para pôr o apartamento certo no carrinho.
  const ids = await owner.query<{ id: string; name: string }>(
    'select r.id, r.name from room r join tenant t on t.id = r.tenant_id where t.slug = $1',
    [PILOT.slug],
  );
  expect(new Map(view.rooms.map((room) => [room.number, room.roomId]))).toEqual(
    new Map(ids.rows.map((row) => [row.name, row.id])),
  );
  const types = await owner.query<{ id: string; name: string; picks: boolean }>(
    `select rt.id, rt.name, rt.guest_picks_unit as picks
     from room_type rt join tenant t on t.id = rt.tenant_id where t.slug = $1`,
    [PILOT.slug],
  );
  expect(
    view.categories.map(({ name, roomTypeId, guestPicksUnit }) => ({
      name,
      roomTypeId,
      guestPicksUnit,
    })),
  ).toEqual(
    expect.arrayContaining(
      types.rows.map((t) => ({ name: t.name, roomTypeId: t.id, guestPicksUnit: t.picks })),
    ),
  );
  expect(view.categories.every((c) => c.guestPicksUnit)).toBe(true);
  expect(view.categories.map(({ prices }) => prices)).toEqual([
    [18000, 23000, 31000],
    [20000, 26000, 33000],
  ]);
  for (const [adults, totals] of [
    [1, [18000, 20000]],
    [2, [23000, 26000]],
    [3, [31000, 33000]],
  ] as const) {
    const quote = await searchAvailability(
      PILOT.slug,
      { checkIn: today, checkOut: tomorrow, adults },
      'test:public-hotel',
      { now: () => options.now },
    );
    expect(quote.roomTypes.map(({ plans }) => plans[0]?.total)).toEqual(totals);
  }
  const twoNights = await getPublicHotelView(PILOT.slug, {
    ...search,
    checkOut: '2026-12-10',
  });
  expect(twoNights?.rooms.find(({ number }) => number === '68')).toMatchObject({
    perNight: 33000,
    total: 66000,
    available: true,
  });
  const serialized = JSON.stringify(view);
  const secrets = await owner.query<{ code: string; name: string }>(
    'select r.code, g.name from reservation r join guest g on g.id = r.guest_id join tenant t on t.id = r.tenant_id where t.slug = $1',
    [PILOT.slug],
  );
  expect(secrets.rows.length).toBeGreaterThan(0);
  for (const { code, name } of secrets.rows) {
    expect(serialized).not.toContain(code);
    expect(serialized).not.toContain(name);
  }
  expect(serialized).not.toContain('Manutenção da unidade');
  expect(serialized).not.toContain('Tipo de outro hotel');

  const otherView = await getPublicHotelView(other.slug, search);
  expect(otherView?.rooms).toEqual([expect.objectContaining({ number: '02', available: true })]);
  expect(otherView?.floorPlan.floors[0]?.wings[0]?.rooms).toEqual([{ number: '02' }]);
  const after = await getPublicHotelView(PILOT.slug, {
    checkIn: '2026-12-10',
    checkOut: '2026-12-11',
  });
  expect(after?.rooms.every((room) => room.available)).toBe(true);
  await owner.query(
    `
    update room_occupancy set active = false
    where kind = 'BLOCK' and tenant_id = (select id from tenant where slug = $1)
  `,
    [PILOT.slug],
  );
  const released = await getPublicHotelView(PILOT.slug, search);
  expect(released?.rooms.find(({ number }) => number === '82')?.available).toBe(true);
  expect(await getPublicHotelView('Não é slug', search)).toBeNull();
  expect(await getPublicHotelView('hotel-inexistente', search)).toBeNull();
});
