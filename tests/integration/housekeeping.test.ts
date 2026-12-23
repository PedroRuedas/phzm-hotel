import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  readRoomStatus,
  translateHousekeepingError,
} from '@/app/(app)/[tenantSlug]/governanca/_lib/housekeeping-action';
import { housekeepingBoard, setRoomStatus } from '@/modules/housekeeping/status';
import { createRoomType } from '@/modules/inventory/inventory';
import { createDeskReservation } from '@/modules/reservations/desk';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { ForbiddenError } from '@/server/auth/errors';
import { db } from '@/server/db/client';
import { withTenant } from '@/server/db/tenant';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner, deleteTenantAsOwner } from '../setup/factories';

const PASSWORD = 'senha-super-segura';
let owner: pg.Client;
const tenants: string[] = [];

interface Hotel {
  tenantId: string;
  slug: string;
  headers: Headers;
  desk: Headers;
  cleaning: Headers;
  roomTypeId: string;
  ratePlanId: string;
}

async function member(tenantId: string, tag: string, role: string): Promise<Headers> {
  const email = `${tag}@example.com`;
  const res = await getAuth().api.signUpEmail({ body: { name: tag, email, password: PASSWORD } });
  await owner.query(
    `insert into member (id, organization_id, user_id, role, created_at)
     values (gen_random_uuid(), $1, $2, $3, now())`,
    [tenantId, res.user.id, role],
  );
  return signInHeaders(email, PASSWORD);
}

async function hotel(tag: string): Promise<Hotel> {
  const suffix = `hk-${tag}-${randomUUID().slice(0, 6)}`;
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
  tenants.push(reg.tenantId);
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
  return {
    tenantId: reg.tenantId,
    slug,
    headers,
    desk: await member(reg.tenantId, `${suffix}-recepcao`, 'front_desk'),
    cleaning: await member(reg.tenantId, `${suffix}-limpeza`, 'housekeeping'),
    roomTypeId: type.id,
    ratePlanId: rows[0]!.id,
  };
}

async function statusOf(h: Hotel, roomId: string): Promise<string> {
  const { rows } = await owner.query<{ s: string }>(
    'select housekeeping_status::text as s from room where id = $1 and tenant_id = $2',
    [roomId, h.tenantId],
  );
  return rows[0]!.s;
}

function eventsOf(h: Hotel, roomId: string) {
  return withTenant(h.tenantId, (tx) =>
    tx.housekeepingEvent.findMany({
      where: { tenantId: h.tenantId, roomId },
      orderBy: { createdAt: 'asc' },
    }),
  );
}

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  for (const id of tenants) await deleteTenantAsOwner(owner, id);
  await owner.end();
  await db.$disconnect();
});

describe('setRoomStatus', () => {
  it('a Limpeza avança, volta um passo e cada mudança grava evento MANUAL e audit', async () => {
    const h = await hotel('flow');
    const room = await createRoomAsOwner(owner, h.tenantId, h.roomTypeId);
    await owner.query(`update room set housekeeping_status = 'DIRTY' where id = $1`, [room.id]);

    await setRoomStatus(h.cleaning, h.slug, { roomId: room.id, to: 'CLEANING' });
    await setRoomStatus(h.cleaning, h.slug, { roomId: room.id, to: 'CLEAN' });
    await setRoomStatus(h.cleaning, h.slug, { roomId: room.id, to: 'CLEANING' });
    expect(await statusOf(h, room.id)).toBe('CLEANING');

    const events = await eventsOf(h, room.id);
    expect(events.map((e) => [e.from, e.to, e.source])).toEqual([
      ['DIRTY', 'CLEANING', 'MANUAL'],
      ['CLEANING', 'CLEAN', 'MANUAL'],
      ['CLEAN', 'CLEANING', 'MANUAL'],
    ]);
    expect(events.every((e) => e.actorUserId)).toBe(true);

    const { rows } = await owner.query<{ n: number }>(
      `select count(*)::int as n from audit_log
        where tenant_id = $1 and action = 'housekeeping.status_changed' and entity_id = $2`,
      [h.tenantId, room.id],
    );
    expect(rows[0]!.n).toBe(3);
  });

  it('a Recepção também pode; o mesmo status de novo não grava nada', async () => {
    const h = await hotel('desk');
    const room = await createRoomAsOwner(owner, h.tenantId, h.roomTypeId);
    await owner.query(`update room set housekeeping_status = 'DIRTY' where id = $1`, [room.id]);
    await setRoomStatus(h.desk, h.slug, { roomId: room.id, to: 'CLEANING' });
    await setRoomStatus(h.desk, h.slug, { roomId: room.id, to: 'CLEANING' });
    expect(await eventsOf(h, room.id)).toHaveLength(1);
  });

  it('Manutenção sem motivo é recusada; com motivo grava; de lá só volta para Sujo', async () => {
    const h = await hotel('maint');
    const room = await createRoomAsOwner(owner, h.tenantId, h.roomTypeId);

    await expect(
      setRoomStatus(h.cleaning, h.slug, { roomId: room.id, to: 'MAINTENANCE' }),
    ).rejects.toThrow(/motivo/i);
    expect(await statusOf(h, room.id)).toBe('CLEAN');

    await setRoomStatus(h.cleaning, h.slug, {
      roomId: room.id,
      to: 'MAINTENANCE',
      reason: 'Ar-condicionado sem gelar',
    });
    expect(await statusOf(h, room.id)).toBe('MAINTENANCE');
    expect((await eventsOf(h, room.id))[0]).toMatchObject({
      to: 'MAINTENANCE',
      reason: 'Ar-condicionado sem gelar',
    });

    await expect(
      setRoomStatus(h.cleaning, h.slug, { roomId: room.id, to: 'CLEAN' }),
    ).rejects.toThrow();
    expect(await statusOf(h, room.id)).toBe('MAINTENANCE');

    await setRoomStatus(h.cleaning, h.slug, { roomId: room.id, to: 'DIRTY' });
    expect(await statusOf(h, room.id)).toBe('DIRTY');
  });

  it('status desconhecido no formulário é recusado, não vira Sujo', async () => {
    const h = await hotel('bogus');
    const room = await createRoomAsOwner(owner, h.tenantId, h.roomTypeId);
    // De Manutenção, Sujo seria uma mudança válida: o valor estranho não pode virar Sujo.
    await owner.query(`update room set housekeeping_status = 'MAINTENANCE' where id = $1`, [
      room.id,
    ]);
    const form = new FormData();
    form.set('roomId', room.id);
    form.set('to', 'LIMPANDO_TUDO');
    const error = await setRoomStatus(h.cleaning, h.slug, readRoomStatus(form)).catch(
      (e: unknown) => e,
    );
    expect(translateHousekeepingError(error, 0)).toEqual({
      ok: false,
      at: 0,
      error: 'Não encontramos esse quarto. Atualize a tela.',
    });
    expect(await statusOf(h, room.id)).toBe('MAINTENANCE');
    expect(await eventsOf(h, room.id)).toHaveLength(0);
  });

  it('quarto de outro hotel não existe para quem pede', async () => {
    const a = await hotel('iso-a');
    const b = await hotel('iso-b');
    const roomB = await createRoomAsOwner(owner, b.tenantId, b.roomTypeId);
    await expect(
      setRoomStatus(a.cleaning, a.slug, { roomId: roomB.id, to: 'MAINTENANCE', reason: 'Teste' }),
    ).rejects.toThrow();
    expect(await statusOf(b, roomB.id)).toBe('CLEAN');
  });

  it('quem não é membro do hotel é recusado', async () => {
    const a = await hotel('nm-a');
    const b = await hotel('nm-b');
    const room = await createRoomAsOwner(owner, a.tenantId, a.roomTypeId);
    await expect(
      setRoomStatus(b.cleaning, a.slug, { roomId: room.id, to: 'MAINTENANCE', reason: 'Teste' }),
    ).rejects.toThrow(ForbiddenError);
  });
});

describe('housekeepingBoard', () => {
  it('agrupa por status, marca sai/chega hoje no fuso do hotel e não traz hóspede', async () => {
    const h = await hotel('board');
    const made = [];
    for (const [i, name] of ['101', '102', '103', '104'].entries()) {
      made.push(
        await createRoomAsOwner(owner, h.tenantId, h.roomTypeId, {
          name,
          floor: '1',
          sortOrder: i,
          active: name !== '104',
        }),
      );
    }
    const [leaving, arriving, plain] = made;
    await owner.query(`update room set housekeeping_status = 'DIRTY' where id = $1`, [leaving!.id]);
    await setRoomStatus(h.cleaning, h.slug, {
      roomId: plain!.id,
      to: 'MAINTENANCE',
      reason: 'Torneira',
    });
    await setRoomStatus(h.cleaning, h.slug, { roomId: plain!.id, to: 'DIRTY' });
    await setRoomStatus(h.cleaning, h.slug, {
      roomId: plain!.id,
      to: 'MAINTENANCE',
      reason: 'Chuveiro',
    });

    const book = (roomId: string, checkIn: string, checkOut: string) =>
      createDeskReservation(h.headers, h.slug, {
        guest: { name: 'Zacarias Pimenteira' },
        stays: [{ roomId, ratePlanId: h.ratePlanId, checkIn, checkOut, adults: 2 }],
      });
    const out = await book(leaving!.id, '2034-02-08', '2034-02-10');
    await owner.query(`update reservation set status = 'CHECKED_IN' where id = $1`, [
      out.reservationId,
    ]);
    await book(arriving!.id, '2034-02-10', '2034-02-12');

    // 01:00 UTC de 11/02 ainda é 22:00 de 10/02 em São Paulo: "hoje" é dia 10.
    const board = await housekeepingBoard(h.cleaning, h.slug, new Date('2034-02-11T01:00:00Z'));

    const flat = Object.values(board.groups).flat();
    expect(flat.map((r) => r.name).sort()).toEqual(['101', '102', '103']);
    expect(board.groups.DIRTY.map((r) => r.name)).toEqual(['101']);
    expect(board.groups.CLEAN.map((r) => r.name)).toEqual(['102']);
    expect(board.groups.MAINTENANCE.map((r) => r.name)).toEqual(['103']);
    expect(board.groups.CLEANING).toEqual([]);
    expect(board.groups.DIRTY[0]).toMatchObject({ leavesToday: true, arrivesToday: false });
    expect(board.groups.CLEAN[0]).toMatchObject({ leavesToday: false, arrivesToday: true });
    expect(board.groups.MAINTENANCE[0]).toMatchObject({
      leavesToday: false,
      arrivesToday: false,
      maintenanceReason: 'Chuveiro',
    });
    expect(board.groups.DIRTY[0]?.maintenanceReason).toBeNull();

    const json = JSON.stringify(board);
    expect(json).not.toMatch(/Zacarias|Pimenteira/);
    expect(Object.keys(flat[0]!).sort()).toEqual(
      ['arrivesToday', 'floor', 'leavesToday', 'maintenanceReason', 'name', 'roomId'].sort(),
    );
  });
});
