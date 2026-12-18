import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createRoomType } from '@/modules/inventory/inventory';
import { createRatePlan, updateRatePlan } from '@/modules/rates/rates';
import { cancelReservation } from '@/modules/reservations/change';
import { createDeskReservation } from '@/modules/reservations/desk';
import { checkDeskStay, getDeskFormOptions } from '@/modules/reservations/desk-form';
import {
  getReservationFolio,
  reservationExists,
  searchReservations,
} from '@/modules/reservations/folio';
import { recordDeskPayment } from '@/modules/reservations/payments';
import { RatePlanInactiveError } from '@/modules/reservations/shared';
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
  rooms: { a: string; b: string };
}

async function hotel(tag: string): Promise<Hotel> {
  const suffix = `folio-${tag}-${randomUUID().slice(0, 6)}`;
  const email = `${suffix}@example.com`;
  const slug = `hotel-${suffix}`;
  const reg = await registerHotel({
    acceptTerms: true,
    ownerName: 'Rita Moura',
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
  return {
    tenantId: reg.tenantId,
    slug,
    headers,
    roomTypeId: type.id,
    ratePlanId: rows[0]!.id,
    rooms: {
      a: (await createRoomAsOwner(owner, reg.tenantId, type.id, { name: '201' })).id,
      b: (await createRoomAsOwner(owner, reg.tenantId, type.id, { name: '202' })).id,
    },
  };
}

async function member(h: Hotel, role: string): Promise<Headers> {
  const email = `folio-${role}-${randomUUID().slice(0, 6)}@example.com`;
  const res = await getAuth().api.signUpEmail({
    body: { name: 'Colega', email, password: PASSWORD },
  });
  await owner.query(
    `insert into member (id, organization_id, user_id, role, created_at)
     values (gen_random_uuid(), $1, $2, $3, now())`,
    [h.tenantId, res.user.id, role],
  );
  return signInHeaders(email, PASSWORD);
}

function book(h: Hotel, guest: string, checkIn: string, checkOut: string, roomId = h.rooms.a) {
  return createDeskReservation(h.headers, h.slug, {
    guest: { name: guest, phone: '+5511987654321', email: 'hospede@example.com' },
    stays: [{ roomId, ratePlanId: h.ratePlanId, checkIn, checkOut, adults: 2 }],
  });
}

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  await owner.end();
  await db.$disconnect();
});

describe('getDeskFormOptions', () => {
  it('tipos com quartos ativos e só planos ativos; hoje no fuso do hotel', async () => {
    const h = await hotel('opts');
    const extra = await createRatePlan(h.headers, h.slug, {
      roomTypeId: h.roomTypeId,
      name: 'Desativado',
      cancellationPolicy: { kind: 'FLEXIBLE', freeUntilDays: 1, refundPctAfter: 0 },
    });
    await updateRatePlan(h.headers, h.slug, { id: extra.id, active: false });
    await owner.query('update room set active = false where id = $1', [h.rooms.b]);
    // Tipo sem quarto não aparece (não há o que vender).
    await createRoomType(h.headers, h.slug, {
      name: 'Vazio',
      baseOccupancy: 1,
      maxOccupancy: 1,
      basePrice: 10000,
    });

    const opts = await getDeskFormOptions(h.headers, h.slug, {
      now: new Date('2030-05-01T02:00:00Z'),
    });
    expect(opts.today).toBe('2030-04-30'); // 23h em São Paulo
    expect(opts.roomTypes).toEqual([
      {
        id: h.roomTypeId,
        name: 'Standard',
        baseOccupancy: 2,
        maxOccupancy: 3,
        rooms: [{ id: h.rooms.a, name: '201' }],
        plans: [{ id: h.ratePlanId, name: 'Tarifa padrão' }],
      },
    ]);
  });

  it('papel sem reservations.write é recusado', async () => {
    const h = await hotel('opts-deny');
    const hk = await member(h, 'housekeeping');
    await expect(getDeskFormOptions(hk, h.slug)).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe('checkDeskStay', () => {
  it('quartos livres do tipo, preço por noite e total, sem escrever nada', async () => {
    const h = await hotel('check');
    await book(h, 'Ocupante', '2031-01-10', '2031-01-12', h.rooms.b);
    const before = await owner.query(
      'select count(*)::int as n from audit_log where tenant_id = $1',
      [h.tenantId],
    );

    const check = await checkDeskStay(h.headers, h.slug, {
      roomTypeId: h.roomTypeId,
      roomId: h.rooms.a,
      ratePlanId: h.ratePlanId,
      checkIn: '2031-01-11',
      checkOut: '2031-01-13',
      adults: 3,
      children: 0,
    });
    expect(check.freeRoomIds).toEqual([h.rooms.a]);
    expect(check.roomAvailable).toBe(true);
    expect(check.overCapacity).toBe(false);
    expect(check.quote).toMatchObject({ total: 50000, minStay: 1, minStayViolated: false });
    expect(check.quote!.nights.map((n) => n.date)).toEqual(['2031-01-11', '2031-01-12']);

    const busy = await checkDeskStay(h.headers, h.slug, {
      roomTypeId: h.roomTypeId,
      roomId: h.rooms.b,
      ratePlanId: h.ratePlanId,
      checkIn: '2031-01-11',
      checkOut: '2031-01-13',
      adults: 2,
      children: 0,
    });
    expect(busy.roomAvailable).toBe(false);

    const after = await owner.query(
      'select count(*)::int as n from audit_log where tenant_id = $1',
      [h.tenantId],
    );
    expect(after.rows).toEqual(before.rows);
  });

  it('acima da capacidade: sem cotação, com o máximo', async () => {
    const h = await hotel('cap');
    const check = await checkDeskStay(h.headers, h.slug, {
      roomTypeId: h.roomTypeId,
      roomId: h.rooms.a,
      ratePlanId: h.ratePlanId,
      checkIn: '2031-02-01',
      checkOut: '2031-02-02',
      adults: 3,
      children: 1,
    });
    expect(check).toMatchObject({ overCapacity: true, maxOccupancy: 3, quote: null });
  });

  it('estadia mínima violada vem na cotação (não lança)', async () => {
    const h = await hotel('min');
    await owner.query(
      `insert into price_rule (id, tenant_id, room_type_id, kind, name, start_date, end_date, pct_adjust, min_stay)
       values (gen_random_uuid(), $1, $2, 'SEASON', 'Alta', '2031-03-01', '2031-03-31', 0, 3)`,
      [h.tenantId, h.roomTypeId],
    );
    const check = await checkDeskStay(h.headers, h.slug, {
      roomTypeId: h.roomTypeId,
      roomId: h.rooms.a,
      ratePlanId: h.ratePlanId,
      checkIn: '2031-03-05',
      checkOut: '2031-03-07',
      adults: 2,
      children: 0,
    });
    expect(check.quote).toMatchObject({ minStay: 3, minStayViolated: true });
  });

  it('sem quarto ou plano: só a lista de livres', async () => {
    const h = await hotel('partial');
    const check = await checkDeskStay(h.headers, h.slug, {
      roomTypeId: h.roomTypeId,
      checkIn: '2031-04-01',
      checkOut: '2031-04-02',
      adults: 1,
      children: 0,
    });
    expect(check).toMatchObject({ roomAvailable: null, quote: null });
    expect(check.freeRoomIds.sort()).toEqual([h.rooms.a, h.rooms.b].sort());
  });

  it('plano desativado: RatePlanInactiveError; plano de outro tipo: NotFoundError', async () => {
    const h = await hotel('plan');
    await updateRatePlan(h.headers, h.slug, { id: h.ratePlanId, active: false });
    const input = {
      roomTypeId: h.roomTypeId,
      roomId: h.rooms.a,
      ratePlanId: h.ratePlanId,
      checkIn: '2031-05-01',
      checkOut: '2031-05-02',
      adults: 1,
      children: 0,
    };
    await expect(checkDeskStay(h.headers, h.slug, input)).rejects.toBeInstanceOf(
      RatePlanInactiveError,
    );
    const other = await hotel('plan-other');
    await expect(
      checkDeskStay(h.headers, h.slug, { ...input, ratePlanId: other.ratePlanId }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('papel sem reservations.write é recusado', async () => {
    const h = await hotel('check-deny');
    const hk = await member(h, 'housekeeping');
    await expect(
      checkDeskStay(hk, h.slug, {
        roomTypeId: h.roomTypeId,
        checkIn: '2031-04-01',
        checkOut: '2031-04-02',
        adults: 1,
        children: 0,
      }),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe('getReservationFolio', () => {
  it('hóspede, estadias com noites, pagamentos, saldo, política e status', async () => {
    const h = await hotel('folio');
    const { reservationId, code } = await book(h, 'Joana Prado', '2031-06-10', '2031-06-12');
    await recordDeskPayment(h.headers, h.slug, {
      reservationId,
      method: 'CASH',
      kind: 'DEPOSIT',
      amount: 20000,
    });

    const folio = await getReservationFolio(h.headers, h.slug, code.toLowerCase());
    expect(folio).toMatchObject({
      id: reservationId,
      code,
      status: 'CONFIRMED',
      channel: 'DESK',
      guest: { name: 'Joana Prado', phone: '+5511987654321', email: 'hospede@example.com' },
      policy: { kind: 'FLEXIBLE', freeUntilDays: 1, refundPctAfter: 0 },
      balance: { total: 50000, extras: 0, paid: 20000, balance: 30000 },
      canPay: true,
      canCancel: true,
    });
    expect(folio.stays).toHaveLength(1);
    expect(folio.stays[0]).toMatchObject({
      roomName: '201',
      roomTypeName: 'Standard',
      ratePlanName: 'Tarifa padrão',
      checkIn: '2031-06-10',
      checkOut: '2031-06-12',
      adults: 2,
      children: 0,
      total: 50000,
    });
    expect(folio.stays[0]!.nights).toEqual([
      { date: '2031-06-10', total: 25000 },
      { date: '2031-06-11', total: 25000 },
    ]);
    expect(folio.payments).toEqual([
      expect.objectContaining({
        method: 'CASH',
        kind: 'DEPOSIT',
        amount: 20000,
        status: 'APPROVED',
      }),
    ]);
  });

  it('cancelada: não aceita pagamento nem cancelar de novo', async () => {
    const h = await hotel('folio-cancel');
    const { reservationId, code } = await book(h, 'Caio', '2031-07-01', '2031-07-02');
    await cancelReservation(h.headers, h.slug, { reservationId });
    const folio = await getReservationFolio(h.headers, h.slug, code);
    expect(folio).toMatchObject({ status: 'CANCELLED', canPay: false, canCancel: false });
  });

  it('código inexistente, malformado ou de outro hotel: NotFoundError', async () => {
    const h = await hotel('folio-nf');
    const other = await hotel('folio-nf-other');
    const { code } = await book(other, 'Alheio', '2031-08-01', '2031-08-02');
    for (const c of [code, 'ZZZZZZ', 'abc', "'; drop table reservation; --"]) {
      await expect(getReservationFolio(h.headers, h.slug, c)).rejects.toBeInstanceOf(NotFoundError);
    }
  });

  it('governança (sem frontdesk.operate) é recusada', async () => {
    const h = await hotel('folio-deny');
    const { code } = await book(h, 'Lia', '2031-09-01', '2031-09-02');
    const hk = await member(h, 'housekeeping');
    await expect(getReservationFolio(hk, h.slug, code)).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe('reservationExists', () => {
  it('só a reserva do próprio hotel, sem diferença de maiúsculas; o resto é false', async () => {
    const h = await hotel('exists');
    const other = await hotel('exists-other');
    const { code } = await book(h, 'Rui', '2031-10-01', '2031-10-02');
    const { code: alien } = await book(other, 'Alheio', '2031-10-01', '2031-10-02');
    expect(await reservationExists(h.headers, h.slug, code)).toBe(true);
    expect(await reservationExists(h.headers, h.slug, code.toLowerCase())).toBe(true);
    for (const c of [alien, 'ZZZZZZ', 'abc', "'; drop table reservation; --"]) {
      expect(await reservationExists(h.headers, h.slug, c)).toBe(false);
    }
  });

  it('governança (sem frontdesk.operate) é recusada', async () => {
    const h = await hotel('exists-deny');
    const { code } = await book(h, 'Lia', '2031-11-01', '2031-11-02');
    const hk = await member(h, 'housekeeping');
    await expect(reservationExists(hk, h.slug, code)).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe('searchReservations', () => {
  it('lista as mais recentes primeiro, busca por código ou nome e pagina', async () => {
    const h = await hotel('search');
    const a = await book(h, 'Ana Beatriz', '2032-01-01', '2032-01-02');
    const b = await book(h, 'Bruno Lima', '2032-01-03', '2032-01-05');
    const c = await book(h, 'Ana Clara', '2032-01-06', '2032-01-07');

    const all = await searchReservations(h.headers, h.slug, {});
    expect(all.items.map((i) => i.code)).toEqual([c.code, b.code, a.code]);
    expect(all.items[1]).toMatchObject({
      guestName: 'Bruno Lima',
      checkIn: '2032-01-03',
      checkOut: '2032-01-05',
      status: 'CONFIRMED',
      total: 50000,
      balance: 50000,
    });
    expect(all).toMatchObject({ page: 1, hasNext: false });

    const byName = await searchReservations(h.headers, h.slug, { q: 'ana' });
    expect(byName.items.map((i) => i.code)).toEqual([c.code, a.code]);
    const byCode = await searchReservations(h.headers, h.slug, { q: b.code.toLowerCase() });
    expect(byCode.items.map((i) => i.code)).toEqual([b.code]);

    const page1 = await searchReservations(h.headers, h.slug, { pageSize: 2 });
    expect(page1).toMatchObject({ page: 1, hasNext: true });
    expect(page1.items).toHaveLength(2);
    const page2 = await searchReservations(h.headers, h.slug, { pageSize: 2, page: 2 });
    expect(page2.items.map((i) => i.code)).toEqual([a.code]);
    expect(page2.hasNext).toBe(false);
  });

  it('não vê reservas de outro hotel', async () => {
    const h = await hotel('search-iso');
    const other = await hotel('search-iso-other');
    await book(other, 'Alheio', '2032-02-01', '2032-02-02');
    expect((await searchReservations(h.headers, h.slug, {})).items).toEqual([]);
  });
});
