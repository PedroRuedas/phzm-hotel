import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ZodError } from 'zod';

import {
  DuplicateNameError,
  RoomHasFutureStaysError,
  RoomTypeInUseError,
  createRoom,
  createRoomType,
  deleteRoomType,
  listInventory,
  updateRoom,
  updateRoomType,
} from '@/modules/inventory/inventory';
import { CANCELLATION_TEMPLATES, createPriceRule, createRatePlan } from '@/modules/rates/rates';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { ForbiddenError, NotFoundError } from '@/server/auth/errors';
import { db } from '@/server/db/client';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner, createRoomTypeAsOwner } from '../setup/factories';

const PASSWORD = 'senha-super-segura';
let owner: pg.Client;

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  await owner.end();
  await db.$disconnect();
});

async function hotel(tag: string) {
  const email = `${tag}@example.com`;
  const result = await registerHotel({
    acceptTerms: true,
    ownerName: 'Maria Souza',
    email,
    password: PASSWORD,
    hotelName: `Hotel ${tag}`,
    slug: `hotel-${tag}`,
  });
  return { ...result, slug: `hotel-${tag}`, headers: await signInHeaders(email, PASSWORD) };
}

async function member(tag: string, tenantId: string, role: string) {
  const email = `${tag}@example.com`;
  const res = await getAuth().api.signUpEmail({ body: { name: tag, email, password: PASSWORD } });
  await owner.query(
    `insert into member (id, organization_id, user_id, role, created_at) values (gen_random_uuid(), $1, $2, $3, now())`,
    [tenantId, res.user.id, role],
  );
  return signInHeaders(email, PASSWORD);
}

const typeInput = {
  name: 'Standard',
  baseOccupancy: 2,
  maxOccupancy: 3,
  basePrice: 25000,
};

describe('inventory', () => {
  it('owner creates room type and rooms, listInventory returns them grouped', async () => {
    const h = await hotel('rooms-a');
    const type = await createRoomType(h.headers, h.slug, typeInput);
    await createRoom(h.headers, h.slug, { roomTypeId: type.id, name: '102', sortOrder: 2 });
    await createRoom(h.headers, h.slug, { roomTypeId: type.id, name: '101', sortOrder: 1 });
    await createRoom(h.headers, h.slug, { roomTypeId: type.id, name: '100', sortOrder: 2 });

    const list = await listInventory(h.headers, h.slug);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ name: 'Standard', basePrice: 25000, extraAdultPrice: 0 });
    expect(list[0]!.rooms.map((r) => r.name)).toEqual(['101', '100', '102']);
    expect(list[0]!.rooms[0]).toMatchObject({ active: true, housekeepingStatus: 'CLEAN' });
  });

  it('front_desk cannot create room type → ForbiddenError', async () => {
    const h = await hotel('rooms-b');
    const fd = await member('rooms-b-fd', h.tenantId, 'front_desk');
    await expect(createRoomType(fd, h.slug, typeInput)).rejects.toBeInstanceOf(ForbiddenError);
    // mas pode listar
    await expect(listInventory(fd, h.slug)).resolves.toEqual([]);
  });

  it("tenant B cannot see or update A's rooms", async () => {
    const a = await hotel('rooms-c-a');
    const b = await hotel('rooms-c-b');
    const type = await createRoomTypeAsOwner(owner, a.tenantId);
    const room = await createRoomAsOwner(owner, a.tenantId, type.id, { name: '1' });

    expect(await listInventory(b.headers, b.slug)).toEqual([]);
    await expect(
      updateRoom(b.headers, b.slug, { id: room.id, name: 'hack' }),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(deleteRoomType(b.headers, b.slug, type.id)).rejects.toBeInstanceOf(NotFoundError);
    const { rows } = await owner.query('select name from room where id = $1', [room.id]);
    expect(rows[0].name).toBe('1');
  });

  it('maxOccupancy < baseOccupancy → ZodError', async () => {
    const h = await hotel('rooms-d');
    await expect(
      createRoomType(h.headers, h.slug, { ...typeInput, baseOccupancy: 3, maxOccupancy: 2 }),
    ).rejects.toBeInstanceOf(ZodError);
  });

  it('duplicate room name in same hotel → friendly error; allowed in another hotel', async () => {
    const a = await hotel('rooms-e-a');
    const b = await hotel('rooms-e-b');
    const ta = await createRoomType(a.headers, a.slug, typeInput);
    const tb = await createRoomType(b.headers, b.slug, typeInput);
    await createRoom(a.headers, a.slug, { roomTypeId: ta.id, name: '101' });

    const err = await createRoom(a.headers, a.slug, { roomTypeId: ta.id, name: '101' }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(DuplicateNameError);
    expect((err as Error).message).toBe('Já existe um quarto com esse nome.');
    await expect(createRoomType(a.headers, a.slug, typeInput)).rejects.toThrow(
      'Já existe um tipo de quarto com esse nome.',
    );

    await expect(
      createRoom(b.headers, b.slug, { roomTypeId: tb.id, name: '101' }),
    ).resolves.toBeDefined();
  });

  it('deleteRoomType with rooms → RoomTypeInUseError; without rooms → ok', async () => {
    const h = await hotel('rooms-f');
    const used = await createRoomType(h.headers, h.slug, typeInput);
    const free = await createRoomType(h.headers, h.slug, { ...typeInput, name: 'Suíte' });
    await createRoom(h.headers, h.slug, { roomTypeId: used.id, name: '1' });

    const err = await deleteRoomType(h.headers, h.slug, used.id).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RoomTypeInUseError);
    expect((err as RoomTypeInUseError).reason).toBe('ROOMS');
    await deleteRoomType(h.headers, h.slug, free.id);
    const list = await listInventory(h.headers, h.slug);
    expect(list.map((t) => t.name)).toEqual(['Standard']);
  });

  it('deleteRoomType with price rules or extra plans → RoomTypeInUseError(PRICING)', async () => {
    const h = await hotel('rooms-l');
    const withRule = await createRoomType(h.headers, h.slug, typeInput);
    await createPriceRule(h.headers, h.slug, {
      roomTypeId: withRule.id,
      kind: 'HOLIDAY',
      name: 'Feriado',
      amount: 30000,
    });
    const withPlan = await createRoomType(h.headers, h.slug, { ...typeInput, name: 'Suíte' });
    await createRatePlan(h.headers, h.slug, {
      roomTypeId: withPlan.id,
      name: 'Não reembolsável',
      cancellationPolicy: CANCELLATION_TEMPLATES.NON_REFUNDABLE,
    });

    for (const id of [withRule.id, withPlan.id]) {
      const err = await deleteRoomType(h.headers, h.slug, id).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RoomTypeInUseError);
      expect((err as RoomTypeInUseError).reason).toBe('PRICING');
      expect((err as Error).message).toBe(
        'Este tipo de quarto tem regras de preço ou planos tarifários extras. Remova-os antes.',
      );
    }
    const { rows } = await owner.query(
      `select (select count(*)::int from room_type where tenant_id = $1) as types,
              (select count(*)::int from rate_plan where tenant_id = $1) as plans,
              (select count(*)::int from price_rule where tenant_id = $1) as rules`,
      [h.tenantId],
    );
    expect(rows[0]).toEqual({ types: 2, plans: 3, rules: 1 });
  });

  it('deleteRoomType removes the default plan with its own audit, then the type', async () => {
    const h = await hotel('rooms-m');
    const type = await createRoomType(h.headers, h.slug, typeInput);
    const plan = await owner.query('select id from rate_plan where room_type_id = $1', [type.id]);

    await deleteRoomType(h.headers, h.slug, type.id);

    const left = await owner.query(
      'select count(*)::int as n from rate_plan where room_type_id = $1',
      [type.id],
    );
    expect(left.rows[0].n).toBe(0);
    const audit = await owner.query(
      `select action, entity_id from audit_log
        where tenant_id = $1 and action in ('rate_plan.deleted', 'room_type.deleted')
        order by created_at, action`,
      [h.tenantId],
    );
    expect(audit.rows).toEqual([
      { action: 'rate_plan.deleted', entity_id: plan.rows[0].id },
      { action: 'room_type.deleted', entity_id: type.id },
    ]);
  });

  it('audit room_type.created written', async () => {
    const h = await hotel('rooms-g');
    const type = await createRoomType(h.headers, h.slug, typeInput);
    const { rows } = await owner.query(
      `select entity, entity_id from audit_log where tenant_id = $1 and action = 'room_type.created'`,
      [h.tenantId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ entity: 'room_type', entity_id: type.id });
    // O plano padrão nasce na mesma transação, também auditado.
    const plans = await owner.query(
      `select name from rate_plan where tenant_id = $1 and room_type_id = $2`,
      [h.tenantId, type.id],
    );
    expect(plans.rows).toEqual([{ name: 'Tarifa padrão' }]);
  });

  it('database CHECKs reject invalid occupancy and negative prices', async () => {
    const h = await hotel('rooms-h');
    const insert = (base: number, max: number, price: number) =>
      owner.query(
        `insert into room_type (id, tenant_id, name, base_occupancy, max_occupancy, base_price)
         values (gen_random_uuid(), $1, gen_random_uuid()::text, $2, $3, $4)`,
        [h.tenantId, base, max, price],
      );
    await expect(insert(0, 2, 100)).rejects.toThrow(/room_type_base_occupancy_check/);
    await expect(insert(3, 2, 100)).rejects.toThrow(/room_type_max_occupancy_check/);
    await expect(insert(1, 2, -1)).rejects.toThrow(/room_type_prices_check/);
  });

  it('partial updateRoomType keeps fields not sent; audit lists only sent keys', async () => {
    const h = await hotel('rooms-i');
    const type = await createRoomType(h.headers, h.slug, {
      ...typeInput,
      photos: ['https://example.com/a.jpg'],
      extraAdultPrice: 5000,
      extraChildPrice: 2500,
      childMaxAge: 10,
      guestPicksUnit: true,
    });
    await updateRoomType(h.headers, h.slug, { id: type.id, name: 'Luxo' });

    const { rows } = await owner.query('select * from room_type where id = $1', [type.id]);
    expect(rows[0]).toMatchObject({
      name: 'Luxo',
      photos: ['https://example.com/a.jpg'],
      extra_adult_price: 5000,
      extra_child_price: 2500,
      child_max_age: 10,
      guest_picks_unit: true,
    });
    const audit = await owner.query(
      `select metadata from audit_log where tenant_id = $1 and action = 'room_type.updated'`,
      [h.tenantId],
    );
    expect(audit.rows[0].metadata).toEqual({ fields: ['name'] });
  });

  it('patch with explicit undefined keys keeps the stored values (room type and room)', async () => {
    const h = await hotel('rooms-undef');
    const type = await createRoomType(h.headers, h.slug, { ...typeInput, childMaxAge: 8 });
    await updateRoomType(h.headers, h.slug, { id: type.id, childMaxAge: undefined, name: 'Luxo' });

    const { rows } = await owner.query('select * from room_type where id = $1', [type.id]);
    expect(rows[0]).toMatchObject({ name: 'Luxo', child_max_age: 8 });

    const room = await createRoom(h.headers, h.slug, { roomTypeId: type.id, name: '201' });
    await updateRoom(h.headers, h.slug, { id: room.id, floor: undefined, name: '202' });
    const audit = await owner.query(
      `select action, metadata from audit_log
        where tenant_id = $1 and action in ('room_type.updated', 'room.updated')
        order by created_at`,
      [h.tenantId],
    );
    expect(audit.rows.map((r) => r.metadata)).toEqual([{ fields: ['name'] }, { fields: ['name'] }]);
  });

  it('partial updateRoom keeps sortOrder; active:false works; audit lists sent keys', async () => {
    const h = await hotel('rooms-j');
    const type = await createRoomType(h.headers, h.slug, typeInput);
    const room = await createRoom(h.headers, h.slug, {
      roomTypeId: type.id,
      name: '1',
      sortOrder: 7,
    });
    await updateRoom(h.headers, h.slug, { id: room.id, name: '1A' });
    await updateRoom(h.headers, h.slug, { id: room.id, active: false });

    const { rows } = await owner.query('select name, sort_order, active from room where id = $1', [
      room.id,
    ]);
    expect(rows[0]).toEqual({ name: '1A', sort_order: 7, active: false });
    const audit = await owner.query(
      `select metadata from audit_log where tenant_id = $1 and action = 'room.updated' order by created_at`,
      [h.tenantId],
    );
    expect(audit.rows.map((r) => r.metadata)).toEqual([
      { fields: ['name'] },
      { fields: ['active'] },
    ]);
  });

  it("room cannot reference another tenant's room type (DB FK and service)", async () => {
    const a = await hotel('rooms-k-a');
    const b = await hotel('rooms-k-b');
    const typeA = await createRoomTypeAsOwner(owner, a.tenantId);
    const typeB = await createRoomType(b.headers, b.slug, typeInput);

    await expect(
      owner.query(
        `insert into room (id, tenant_id, room_type_id, name) values (gen_random_uuid(), $1, $2, 'x')`,
        [b.tenantId, typeA.id],
      ),
    ).rejects.toThrow(/room_tenant_id_room_type_id_fkey/);
    await expect(
      createRoom(b.headers, b.slug, { roomTypeId: typeA.id, name: 'x' }),
    ).rejects.toBeInstanceOf(NotFoundError);
    const room = await createRoom(b.headers, b.slug, { roomTypeId: typeB.id, name: 'y' });
    await expect(
      updateRoom(b.headers, b.slug, { id: room.id, roomTypeId: typeA.id }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('declares RoomHasFutureStaysError', () => {
    expect(new RoomHasFutureStaysError().code).toBe('ROOM_HAS_FUTURE_STAYS');
  });
});
