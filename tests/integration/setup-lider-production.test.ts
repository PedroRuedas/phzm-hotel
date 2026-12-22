import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { hotelLiderFloorPlan } from '@/brands/hotel-lider/floor-plan';
import {
  LiderHotelNotFoundError,
  setupLiderProduction,
} from '@/modules/demo/setup-lider-production';
import { getPublicBrand } from '@/modules/tenants/public-brand';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { db } from '@/server/db/client';
import { withTenant } from '@/server/db/tenant';

import { ownerUrl } from '../setup/db';
import { deleteTenantBySlugAsOwner } from '../setup/factories';

let owner: pg.Client;
const suffix = randomUUID().slice(0, 6);
const slug = `lider-prod-${suffix}`;
const email = `lider-prod-${suffix}@phzm.local`;
const totalRooms = hotelLiderFloorPlan.floors.reduce(
  (sum, floor) => sum + floor.wings.reduce((n, wing) => n + wing.rooms.length, 0),
  0,
);

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  const ofUser = '(select id from "user" where email = $1)';
  await deleteTenantBySlugAsOwner(owner, slug);
  await owner.query(`delete from session where user_id in ${ofUser}`, [email]);
  await owner.query(`delete from account where user_id in ${ofUser}`, [email]);
  await owner.query('delete from "user" where email = $1', [email]);
  await owner.end();
  await db.$disconnect();
});

const counts = (tenantId: string) =>
  withTenant(tenantId, async (tx) => ({
    roomTypes: await tx.roomType.count({ where: { tenantId } }),
    rooms: await tx.room.count({ where: { tenantId } }),
    reservations: await tx.reservation.count({ where: { tenantId } }),
    guests: await tx.guest.count({ where: { tenantId } }),
    blocks: await tx.block.count({ where: { tenantId } }),
    status: (
      await tx.tenant.findUniqueOrThrow({
        where: { id: tenantId },
        select: { status: true },
      })
    ).status,
  }));

describe('setupLiderProduction', () => {
  it('recusa hotel que não existe', async () => {
    await expect(setupLiderProduction(owner, { slug: `nao-existe-${suffix}` })).rejects.toThrow(
      LiderHotelNotFoundError,
    );
  });

  it('monta a planta, a marca e a assinatura sem nada de exemplo, e é idempotente', async () => {
    const hotel = await registerHotel({
      acceptTerms: true,
      slug,
      email,
      password: 'senha-lider-segura',
      hotelName: 'Hotel Líder',
      ownerName: 'Dono do Líder',
    });

    const first = await setupLiderProduction(owner, { slug });
    expect(first).toMatchObject({ tenantId: hotel.tenantId, roomsCreated: totalRooms });
    expect(first.brandChanged).toBe(true);
    expect(await counts(hotel.tenantId)).toEqual({
      roomTypes: hotelLiderFloorPlan.categories.length,
      rooms: totalRooms,
      reservations: 0,
      guests: 0,
      blocks: 0,
      status: 'ACTIVE',
    });
    expect((await getPublicBrand(slug))?.brand.key).toBe('hotel-lider');

    const second = await setupLiderProduction(owner, { slug });
    expect(second).toMatchObject({ roomsCreated: 0, brandChanged: false });
    expect((await counts(hotel.tenantId)).rooms).toBe(totalRooms);
  });
});
