import { randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { GET } from '@/app/ical/[file]/route';
import { createRoomType } from '@/modules/inventory/inventory';
import { serveIcalExport } from '@/modules/ical/export';
import { addIcalFeed, getRoomCalendars, rotateExportToken } from '@/modules/ical/feeds';
import { parseIcal } from '@/modules/ical/parse';
import { syncIcalFeed } from '@/modules/ical/sync';
import { createBlock } from '@/modules/reservations/blocks';
import { createDeskReservation } from '@/modules/reservations/desk';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { db } from '@/server/db/client';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner } from '../setup/factories';

process.env.PAYMENTS_ENCRYPTION_KEY = randomBytes(32).toString('base64');
const PASSWORD = 'senha-super-segura';
const NOW = new Date('2034-02-01T15:00:00Z');
const deps = { now: () => NOW };
let owner: pg.Client;

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  await owner.end();
  await db.$disconnect();
});

function cal(uid: string, start: string, end: string): string {
  return [
    'BEGIN:VCALENDAR',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTART;VALUE=DATE:${start}`,
    `DTEND;VALUE=DATE:${end}`,
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');
}

const tokenOf = (url: string) => /\/ical\/(.+\.ics)$/.exec(url)![1]!;
const ip = () => `10.9.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;

async function setup() {
  const slug = `ical-e-${randomUUID().slice(0, 8)}`;
  const { tenantId } = await registerHotel({
    acceptTerms: true,
    ownerName: 'Maria Souza',
    email: `${slug}@example.com`,
    password: PASSWORD,
    hotelName: 'Pousada Exporta',
    slug,
  });
  const headers = await signInHeaders(`${slug}@example.com`, PASSWORD);
  const type = await createRoomType(headers, slug, {
    name: 'Standard',
    baseOccupancy: 2,
    maxOccupancy: 2,
    basePrice: 25000,
  });
  const room = await createRoomAsOwner(owner, tenantId, type.id, { name: '101' });
  const { rows: plans } = await owner.query<{ id: string }>(
    'select id from rate_plan where room_type_id = $1',
    [type.id],
  );
  const view = await getRoomCalendars(headers, slug, room.id);
  const files = Object.fromEntries(view.exports.map((e) => [e.channel, tokenOf(e.url)]));
  const book = (checkIn: string, checkOut: string) =>
    createDeskReservation(headers, slug, {
      guest: { name: 'Ana Sigilosa', phone: '+5511988887777', email: 'ana@sigilo.com' },
      stays: [{ roomId: room.id, ratePlanId: plans[0]!.id, checkIn, checkOut, adults: 2 }],
    });
  async function importFrom(channel: 'BOOKING' | 'AIRBNB', uid: string, s: string, e: string) {
    const { feedId } = await addIcalFeed(headers, slug, {
      roomId: room.id,
      channel,
      url: `https://${channel.toLowerCase()}.example.com/${uid}.ics`,
    });
    await syncIcalFeed(tenantId, feedId, { now: () => NOW, fetch: async () => cal(uid, s, e) });
  }
  return { tenantId, slug, headers, room, files, book, importFrom };
}

function eventsOf(body: string) {
  return parseIcal(body, { timezone: 'America/Sao_Paulo', today: '2033-01-01' as never });
}

describe('exportação do calendário do quarto', () => {
  it('traz estadias, manutenção e bloqueios de outros canais; nunca os do mesmo canal', async () => {
    const h = await setup();
    const { code } = await h.book('2034-03-01', '2034-03-03');
    await createBlock(h.headers, h.slug, {
      roomId: h.room.id,
      startDate: '2034-03-05',
      endDate: '2034-03-06',
      reason: 'Pintura',
    });
    await h.importFrom('AIRBNB', 'do-airbnb', '20340310', '20340312');
    await h.importFrom('BOOKING', 'do-booking', '20340320', '20340322');

    const res = await serveIcalExport(h.files.BOOKING!, ip(), deps);
    expect(res.status).toBe(200);
    const body = res.status === 200 ? res.body : '';
    expect(eventsOf(body).map((e) => [e.startDate, e.endDate])).toEqual([
      ['2034-03-01', '2034-03-03'],
      ['2034-03-05', '2034-03-06'],
      ['2034-03-10', '2034-03-12'],
    ]);
    for (const event of eventsOf(body)) expect(event.uid).toMatch(/^[0-9a-f-]{36}@phzm$/);
    for (const secret of ['Ana', 'Sigilosa', '98888', 'sigilo.com', code, 'Pintura', 'do-airbnb']) {
      expect(body).not.toContain(secret);
    }

    const airbnb = await serveIcalExport(h.files.AIRBNB!, ip(), deps);
    const forAirbnb = airbnb.status === 200 ? eventsOf(airbnb.body) : [];
    expect(forAirbnb.map((e) => e.startDate)).toEqual(['2034-03-01', '2034-03-05', '2034-03-20']);

    const other = await serveIcalExport(h.files.OTHER!, ip(), deps);
    expect(other.status === 200 ? eventsOf(other.body) : []).toHaveLength(4);
  });

  it('estadia cancelada (ocupação inativa) e eventos de mais de 30 dias atrás ficam de fora', async () => {
    const h = await setup();
    const { reservationId } = await h.book('2034-03-01', '2034-03-03');
    await owner.query(
      `update room_occupancy set active = false
        where stay_id in (select id from stay where reservation_id = $1)`,
      [reservationId],
    );
    const blockId = randomUUID();
    await owner.query(
      `insert into block (id, tenant_id, room_id, kind, start_date, end_date)
       values ($1, $2, $3, 'MAINTENANCE', '2033-12-01', '2033-12-02')`,
      [blockId, h.tenantId, h.room.id],
    );
    await owner.query(
      `insert into room_occupancy (id, tenant_id, room_id, start_date, end_date, kind, block_id)
       values (gen_random_uuid(), $1, $2, '2033-12-01', '2033-12-02', 'BLOCK', $3)`,
      [h.tenantId, h.room.id, blockId],
    );
    await h.book('2034-01-20', '2034-01-22');
    const res = await serveIcalExport(h.files.BOOKING!, ip(), deps);
    const events = res.status === 200 ? eventsOf(res.body) : [];
    expect(events.map((e) => e.startDate)).toEqual(['2034-01-20']);
  });

  it('token desconhecido, girado ou sem .ics → 404 igual', async () => {
    const h = await setup();
    const unknown = await serveIcalExport(`${'A'.repeat(43)}.ics`, ip(), deps);
    const noExt = await serveIcalExport(h.files.BOOKING!.replace('.ics', ''), ip(), deps);
    const traversal = await serveIcalExport('..%2F..%2Fetc.ics', ip(), deps);
    const { url } = await rotateExportToken(h.headers, h.slug, {
      roomId: h.room.id,
      channel: 'BOOKING',
    });
    const rotated = await serveIcalExport(h.files.BOOKING!, ip(), deps);
    for (const res of [unknown, noExt, traversal, rotated]) expect(res).toEqual({ status: 404 });
    expect((await serveIcalExport(tokenOf(url), ip(), deps)).status).toBe(200);
  });

  it('o link de um hotel nunca mostra o quarto de outro', async () => {
    const a = await setup();
    const b = await setup();
    await b.book('2034-03-01', '2034-03-03');
    const res = await serveIcalExport(a.files.BOOKING!, ip(), deps);
    expect(res.status === 200 ? eventsOf(res.body) : null).toEqual([]);
  });

  it('61º pedido do mesmo IP no minuto → 429', async () => {
    const h = await setup();
    const sameIp = ip();
    for (let i = 0; i < 60; i++) {
      expect((await serveIcalExport(h.files.BOOKING!, sameIp, deps)).status).toBe(200);
    }
    const blocked = await serveIcalExport(h.files.BOOKING!, sameIp, deps);
    expect(blocked.status).toBe(429);
    expect(blocked.status === 429 && blocked.retryAfterSeconds).toBeGreaterThan(0);
  });

  it('a rota responde text/calendar, sem cache, e 404 em texto puro', async () => {
    const h = await setup();
    const ok = await GET(
      new Request('http://localhost/ical/x', { headers: { 'x-real-ip': ip() } }),
      { params: Promise.resolve({ file: h.files.BOOKING! }) },
    );
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toBe('text/calendar; charset=utf-8');
    expect(ok.headers.get('cache-control')).toBe('no-store');
    expect(await ok.text()).toContain('BEGIN:VCALENDAR');
    const missing = await GET(
      new Request('http://localhost/ical/x', { headers: { 'x-real-ip': ip() } }),
      { params: Promise.resolve({ file: 'nada.ics' }) },
    );
    expect(missing.status).toBe(404);
    expect(missing.headers.get('cache-control')).toBe('no-store');
  });
});
