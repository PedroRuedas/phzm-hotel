import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ZodError } from 'zod';

import { createRoomType } from '@/modules/inventory/inventory';
import { createDeskReservation } from '@/modules/reservations/desk';
import { ExternalBlockError, createBlock, removeBlock } from '@/modules/reservations/blocks';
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

// Slugs `hotel-blk-*` com sufixo aleatório: o banco de teste é compartilhado.
async function hotel(tag: string): Promise<Hotel> {
  const suffix = `blk-${tag}-${randomUUID().slice(0, 6)}`;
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

async function newRoom(h: Hotel, active = true): Promise<string> {
  return (await createRoomAsOwner(owner, h.tenantId, h.roomTypeId, { active })).id;
}

function book(h: Hotel, roomId: string, checkIn: string, checkOut: string) {
  return createDeskReservation(h.headers, h.slug, {
    guest: { name: 'João da Silva' },
    stays: [{ roomId, ratePlanId: h.ratePlanId, checkIn, checkOut, adults: 2, children: 0 }],
  });
}

async function housekeeper(h: Hotel): Promise<Headers> {
  const email = `blk-hk-${randomUUID().slice(0, 6)}@example.com`;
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

async function blockRows(blockId: string) {
  const { rows } = await owner.query<{ blocks: number; occupancies: number }>(
    `select (select count(*)::int from block where id = $1) as blocks,
            (select count(*)::int from room_occupancy where block_id = $1) as occupancies`,
    [blockId],
  );
  return rows[0]!;
}

async function externalBlock(h: Hotel, roomId: string, start: string, end: string) {
  const id = randomUUID();
  await owner.query(
    `insert into block (id, tenant_id, room_id, kind, start_date, end_date, external_uid)
     values ($1, $2, $3, 'EXTERNAL', $4, $5, 'ical-uid-1')`,
    [id, h.tenantId, roomId, start, end],
  );
  await owner.query(
    `insert into room_occupancy (id, tenant_id, room_id, start_date, end_date, kind, block_id, active)
     values (gen_random_uuid(), $1, $2, $4, $5, 'BLOCK', $3, true)`,
    [h.tenantId, roomId, id, start, end],
  );
  return id;
}

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  await owner.end();
  await db.$disconnect();
});

describe('createBlock', () => {
  it('creates a MAINTENANCE block with its occupancy and audits block.created', async () => {
    const h = await hotel('create');
    const roomId = await newRoom(h);
    const { blockId } = await createBlock(h.headers, h.slug, {
      roomId,
      startDate: '2032-05-10',
      endDate: '2032-05-13',
      reason: '  Troca do ar-condicionado ',
    });
    const { rows } = await owner.query(
      `select b.kind, b.reason, b.created_by_user_id, o.active, o.kind as okind
         from block b join room_occupancy o on o.block_id = b.id where b.id = $1`,
      [blockId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: 'MAINTENANCE',
      reason: 'Troca do ar-condicionado',
      active: true,
      okind: 'BLOCK',
    });
    expect(rows[0].created_by_user_id).toBeTruthy();
    const { rows: audit } = await owner.query(
      `select metadata from audit_log where tenant_id = $1 and action = 'block.created' and entity_id = $2`,
      [h.tenantId, blockId],
    );
    expect(audit).toHaveLength(1);
    expect(audit[0].metadata).toMatchObject({
      roomId,
      startDate: '2032-05-10',
      endDate: '2032-05-13',
    });
  });

  it('block over a stay -> RoomUnavailableError, nothing written', async () => {
    const h = await hotel('over-stay');
    const roomId = await newRoom(h);
    await book(h, roomId, '2032-06-10', '2032-06-13');
    await expect(
      createBlock(h.headers, h.slug, { roomId, startDate: '2032-06-12', endDate: '2032-06-15' }),
    ).rejects.toBeInstanceOf(RoomUnavailableError);
    const { rows } = await owner.query(
      'select count(*)::int as n from block where tenant_id = $1',
      [h.tenantId],
    );
    expect(rows[0].n).toBe(0);
  });

  it('stay over a block -> RoomUnavailableError', async () => {
    const h = await hotel('stay-over');
    const roomId = await newRoom(h);
    await createBlock(h.headers, h.slug, {
      roomId,
      startDate: '2032-07-10',
      endDate: '2032-07-14',
    });
    await expect(book(h, roomId, '2032-07-12', '2032-07-16')).rejects.toBeInstanceOf(
      RoomUnavailableError,
    );
  });

  it('adjacent block and stay (checkout day = block start) do not conflict', async () => {
    const h = await hotel('adjacent');
    const roomId = await newRoom(h);
    await book(h, roomId, '2032-08-10', '2032-08-12');
    await expect(
      createBlock(h.headers, h.slug, { roomId, startDate: '2032-08-12', endDate: '2032-08-14' }),
    ).resolves.toHaveProperty('blockId');
  });

  it('block on an inactive room -> RoomInactiveError, no block row left', async () => {
    const h = await hotel('inactive');
    const roomId = await newRoom(h, false);
    await expect(
      createBlock(h.headers, h.slug, { roomId, startDate: '2032-09-01', endDate: '2032-09-03' }),
    ).rejects.toBeInstanceOf(RoomInactiveError);
    const { rows } = await owner.query(
      'select count(*)::int as n from block where tenant_id = $1',
      [h.tenantId],
    );
    expect(rows[0].n).toBe(0);
  });

  it('a room from another hotel -> NotFoundError', async () => {
    const h = await hotel('x-room-a');
    const other = await hotel('x-room-b');
    const foreignRoom = await newRoom(other);
    await expect(
      createBlock(h.headers, h.slug, {
        roomId: foreignRoom,
        startDate: '2032-09-01',
        endDate: '2032-09-03',
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('validates input: end after start, span limit, real dates; blank reason is missing', async () => {
    const h = await hotel('zod');
    const roomId = await newRoom(h);
    await expect(
      createBlock(h.headers, h.slug, { roomId, startDate: '2032-09-05', endDate: '2032-09-05' }),
    ).rejects.toBeInstanceOf(ZodError);
    await expect(
      createBlock(h.headers, h.slug, { roomId, startDate: '2032-02-30', endDate: '2032-03-05' }),
    ).rejects.toBeInstanceOf(ZodError);
    await expect(
      createBlock(h.headers, h.slug, { roomId, startDate: '2032-01-01', endDate: '2034-01-01' }),
    ).rejects.toBeInstanceOf(ZodError);
    const { blockId } = await createBlock(h.headers, h.slug, {
      roomId,
      startDate: '2032-09-05',
      endDate: '2032-09-06',
      reason: '   ',
    });
    const { rows } = await owner.query('select reason from block where id = $1', [blockId]);
    expect(rows[0].reason).toBeNull();
  });

  it('housekeeping -> ForbiddenError', async () => {
    const h = await hotel('hk-create');
    const roomId = await newRoom(h);
    const hk = await housekeeper(h);
    await expect(
      createBlock(hk, h.slug, { roomId, startDate: '2032-09-01', endDate: '2032-09-03' }),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe('removeBlock', () => {
  it('remove block frees nights: deletes block and occupancy, audits, stay can take them', async () => {
    const h = await hotel('remove');
    const roomId = await newRoom(h);
    const { blockId } = await createBlock(h.headers, h.slug, {
      roomId,
      startDate: '2032-10-10',
      endDate: '2032-10-14',
    });
    await removeBlock(h.headers, h.slug, { blockId });

    expect(await blockRows(blockId)).toEqual({ blocks: 0, occupancies: 0 });
    const { rows: audit } = await owner.query(
      `select metadata from audit_log where tenant_id = $1 and action = 'block.removed' and entity_id = $2`,
      [h.tenantId, blockId],
    );
    expect(audit).toHaveLength(1);
    expect(audit[0].metadata).toMatchObject({
      roomId,
      startDate: '2032-10-10',
      endDate: '2032-10-14',
    });
    await expect(book(h, roomId, '2032-10-11', '2032-10-13')).resolves.toHaveProperty('code');
  });

  it('cannot remove EXTERNAL block, and nothing changes', async () => {
    const h = await hotel('external');
    const roomId = await newRoom(h);
    const blockId = await externalBlock(h, roomId, '2032-11-10', '2032-11-14');
    // Erro próprio (não um ForbiddenError genérico): a interface traduz só este caso.
    const refusal = removeBlock(h.headers, h.slug, { blockId });
    await expect(refusal).rejects.toBeInstanceOf(ExternalBlockError);
    await expect(refusal).rejects.not.toBeInstanceOf(ForbiddenError);
    expect(await blockRows(blockId)).toEqual({ blocks: 1, occupancies: 1 });
    const { rows } = await owner.query(
      `select count(*)::int as n from audit_log where tenant_id = $1 and action = 'block.removed'`,
      [h.tenantId],
    );
    expect(rows[0].n).toBe(0);
  });

  it("another hotel's block -> NotFoundError, untouched", async () => {
    const h = await hotel('x-rm-a');
    const other = await hotel('x-rm-b');
    const roomId = await newRoom(other);
    const { blockId } = await createBlock(other.headers, other.slug, {
      roomId,
      startDate: '2032-11-20',
      endDate: '2032-11-22',
    });
    await expect(removeBlock(h.headers, h.slug, { blockId })).rejects.toBeInstanceOf(NotFoundError);
    expect(await blockRows(blockId)).toEqual({ blocks: 1, occupancies: 1 });
  });

  it('housekeeping -> ForbiddenError', async () => {
    const h = await hotel('hk-remove');
    const roomId = await newRoom(h);
    const { blockId } = await createBlock(h.headers, h.slug, {
      roomId,
      startDate: '2032-12-01',
      endDate: '2032-12-03',
    });
    const hk = await housekeeper(h);
    await expect(removeBlock(hk, h.slug, { blockId })).rejects.toBeInstanceOf(ForbiddenError);
    expect(await blockRows(blockId)).toEqual({ blocks: 1, occupancies: 1 });
  });
});
