import { randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { getCalendarAlerts } from '@/modules/ical/alerts';
import { addIcalFeed } from '@/modules/ical/feeds';
import { syncIcalFeed } from '@/modules/ical/sync';
import { createRoomType } from '@/modules/inventory/inventory';
import { createDeskReservation } from '@/modules/reservations/desk';
import { checkIn } from '@/modules/reservations/lifecycle';
import { getNoShowSuggestions } from '@/modules/reservations/no-show-suggestions';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { ForbiddenError } from '@/server/auth/errors';
import { db } from '@/server/db/client';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner } from '../setup/factories';

process.env.PAYMENTS_ENCRYPTION_KEY = randomBytes(32).toString('base64');
const PASSWORD = 'senha-super-segura';
const NOW = new Date('2034-02-01T15:00:00Z');
let owner: pg.Client;

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  await owner.end();
  await db.$disconnect();
});

/** Instante UTC de um horário de São Paulo (UTC-3, sem horário de verão em 2034). */
function sp(date: string, time: string): () => Date {
  const at = new Date(`${date}T${time}:00-03:00`);
  return () => at;
}

function cal(...events: Array<[uid: string, start: string, end: string]>): string {
  const body = events.flatMap(([uid, start, end]) => [
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTART;VALUE=DATE:${start.replaceAll('-', '')}`,
    `DTEND;VALUE=DATE:${end.replaceAll('-', '')}`,
    'END:VEVENT',
  ]);
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', ...body, 'END:VCALENDAR', ''].join('\r\n');
}

async function hotel(tag: string) {
  const slug = `ical-al-${tag}-${randomUUID().slice(0, 6)}`;
  const { tenantId } = await registerHotel({
    acceptTerms: true,
    ownerName: 'Maria Souza',
    email: `${slug}@example.com`,
    password: PASSWORD,
    hotelName: 'Pousada Alerta',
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
  async function book(checkInDate: string, checkOutDate: string, roomId = room.id) {
    const res = await createDeskReservation(headers, slug, {
      guest: { name: 'Ana Local' },
      stays: [
        {
          roomId,
          ratePlanId: plans[0]!.id,
          checkIn: checkInDate,
          checkOut: checkOutDate,
          adults: 2,
        },
      ],
    });
    const { rows } = await owner.query<{ code: string }>(
      'select code from reservation where id = $1',
      [res.reservationId],
    );
    return { reservationId: res.reservationId, code: rows[0]!.code };
  }
  async function staff(role: 'housekeeping' | 'front_desk') {
    const email = `${slug}-${role}@example.com`;
    const { user } = await getAuth().api.signUpEmail({
      body: { name: role, email, password: PASSWORD },
    });
    await owner.query(
      `insert into member (id, organization_id, user_id, role, created_at)
       values (gen_random_uuid(), $1, $2, $3, now())`,
      [tenantId, user.id, role],
    );
    return signInHeaders(email, PASSWORD);
  }
  return { tenantId, slug, headers, room, typeId: type.id, book, staff };
}

async function feedFor(h: Awaited<ReturnType<typeof hotel>>, channel: 'BOOKING' | 'AIRBNB') {
  const { feedId } = await addIcalFeed(h.headers, h.slug, {
    roomId: h.room.id,
    channel,
    url: `https://${channel.toLowerCase()}.example.com/ical/${h.slug}.ics`,
  });
  return feedId;
}

function deps(body: string) {
  return { now: () => NOW, fetch: async () => body };
}

describe('getCalendarAlerts', () => {
  it('lista só os conflitos abertos, com o quarto, o canal e o código da reserva', async () => {
    const h = await hotel('cf');
    const feedId = await feedFor(h, 'BOOKING');
    const { code } = await h.book('2034-03-11', '2034-03-12');
    await syncIcalFeed(h.tenantId, feedId, deps(cal(['choque', '2034-03-10', '2034-03-13'])));

    const alerts = await getCalendarAlerts(h.headers, h.slug, { now: () => NOW });
    expect(alerts.conflicts).toEqual([
      {
        id: expect.any(String),
        roomId: h.room.id,
        roomName: '101',
        channel: 'BOOKING',
        startDate: '2034-03-10',
        endDate: '2034-03-13',
        reservationCode: code,
      },
    ]);

    // O evento sumiu do Booking: o conflito é resolvido e sai da lista.
    await syncIcalFeed(h.tenantId, feedId, deps(cal()));
    expect((await getCalendarAlerts(h.headers, h.slug, { now: () => NOW })).conflicts).toEqual([]);
  });

  it('calendário parado há mais de 2 h aparece; recente ou nunca sincronizado, não', async () => {
    const h = await hotel('st');
    const booking = await feedFor(h, 'BOOKING');
    const airbnb = await feedFor(h, 'AIRBNB');
    const lastSuccess = new Date(NOW.getTime() - 3 * 3600_000);
    await owner.query(
      'update ical_feed set last_sync_at = $2, last_success_at = $3 where id = $1',
      [booking, NOW, lastSuccess],
    );
    await owner.query(
      'update ical_feed set last_sync_at = $2, last_success_at = $2 where id = $1',
      [airbnb, new Date(NOW.getTime() - 3600_000)],
    );

    const alerts = await getCalendarAlerts(h.headers, h.slug, { now: () => NOW });
    expect(alerts.stale).toEqual([
      {
        feedId: booking,
        roomId: h.room.id,
        roomName: '101',
        channel: 'BOOKING',
        lastSuccessAt: lastSuccess,
      },
    ]);
    // Duas horas depois, o do Airbnb também parou.
    const later = await getCalendarAlerts(h.headers, h.slug, {
      now: () => new Date(NOW.getTime() + 2 * 3600_000),
    });
    expect(later.stale.map((s) => s.channel).sort()).toEqual(['AIRBNB', 'BOOKING']);
  });

  it('não mostra conflitos nem calendários de outro hotel', async () => {
    const a = await hotel('iso-a');
    const b = await hotel('iso-b');
    const feedId = await feedFor(b, 'BOOKING');
    await b.book('2034-03-11', '2034-03-12');
    await syncIcalFeed(b.tenantId, feedId, deps(cal(['x', '2034-03-10', '2034-03-13'])));
    await owner.query('update ical_feed set last_sync_at = $2 where id = $1', [
      feedId,
      new Date(NOW.getTime() - 5 * 3600_000),
    ]);
    expect(await getCalendarAlerts(a.headers, a.slug, { now: () => NOW })).toEqual({
      conflicts: [],
      stale: [],
    });
  });

  it('limpeza → ForbiddenError', async () => {
    const h = await hotel('hk');
    const cleaning = await h.staff('housekeeping');
    await expect(getCalendarAlerts(cleaning, h.slug)).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe('getNoShowSuggestions', () => {
  it('antes do corte nada; depois, a reserva confirmada que não chegou', async () => {
    const h = await hotel('ns');
    const { reservationId, code } = await h.book('2034-02-10', '2034-02-12');
    expect(
      await getNoShowSuggestions(h.headers, h.slug, { now: sp('2034-02-10', '17:59') }),
    ).toEqual([]);
    expect(
      await getNoShowSuggestions(h.headers, h.slug, { now: sp('2034-02-10', '18:00') }),
    ).toEqual([{ reservationId, code, guestName: 'Ana Local' }]);
  });

  it('quem já fez check-in não aparece', async () => {
    const h = await hotel('ns-in');
    const { reservationId } = await h.book('2034-02-10', '2034-02-12');
    await checkIn(h.headers, h.slug, { reservationId }, { now: sp('2034-02-10', '14:00') });
    expect(
      await getNoShowSuggestions(h.headers, h.slug, { now: sp('2034-02-10', '19:00') }),
    ).toEqual([]);
  });

  it('reserva de outro hotel nunca aparece', async () => {
    const a = await hotel('ns-a');
    const b = await hotel('ns-b');
    await b.book('2034-02-10', '2034-02-12');
    expect(
      await getNoShowSuggestions(a.headers, a.slug, { now: sp('2034-02-10', '19:00') }),
    ).toEqual([]);
  });

  it('limpeza → ForbiddenError', async () => {
    const h = await hotel('ns-hk');
    const cleaning = await h.staff('housekeeping');
    await expect(getNoShowSuggestions(cleaning, h.slug)).rejects.toBeInstanceOf(ForbiddenError);
  });
});
