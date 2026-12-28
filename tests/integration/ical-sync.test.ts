import { randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createRoomType } from '@/modules/inventory/inventory';
import { IcalFetchError } from '@/modules/ical/fetch';
import { addIcalFeed } from '@/modules/ical/feeds';
import { syncFeedNow, syncIcalFeed, syncTenantFeeds } from '@/modules/ical/sync';
import { createDeskReservation } from '@/modules/reservations/desk';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { ForbiddenError, NotFoundError } from '@/server/auth/errors';
import { db } from '@/server/db/client';
import type { OwnerQuery } from '@/server/db/owner';
import { RateLimitedError } from '@/server/security/rate-limit';
import { runIcalSync } from '@/worker/jobs/ical-sync';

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

function cal(...events: Array<[uid: string, start: string, end: string, extra?: string]>): string {
  const body = events.flatMap(([uid, start, end, extra]) => [
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTART;VALUE=DATE:${start.replaceAll('-', '')}`,
    `DTEND;VALUE=DATE:${end.replaceAll('-', '')}`,
    ...(extra ? [extra] : []),
    'END:VEVENT',
  ]);
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', ...body, 'END:VCALENDAR', ''].join('\r\n');
}

async function setup() {
  const slug = `ical-s-${randomUUID().slice(0, 8)}`;
  const { tenantId } = await registerHotel({
    acceptTerms: true,
    ownerName: 'Maria Souza',
    email: `${slug}@example.com`,
    password: PASSWORD,
    hotelName: 'Pousada Sincronia',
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
  const { feedId } = await addIcalFeed(headers, slug, {
    roomId: room.id,
    channel: 'BOOKING',
    url: `https://admin.booking.com/ical/${slug}.ics`,
  });
  let body: string | Error = cal();
  const deps = {
    now: () => NOW,
    fetch: async () => {
      if (body instanceof Error) throw body;
      return body;
    },
  };
  const serve = (next: string | Error) => {
    body = next;
  };
  async function blocks() {
    const { rows } = await owner.query<{
      external_uid: string;
      start_date: string;
      end_date: string;
      active: boolean | null;
    }>(
      `select b.external_uid, to_char(b.start_date, 'YYYY-MM-DD') as start_date,
              to_char(b.end_date, 'YYYY-MM-DD') as end_date, o.active
         from block b left join room_occupancy o on o.block_id = b.id
        where b.ical_feed_id = $1 order by b.start_date`,
      [feedId],
    );
    return rows;
  }
  async function conflicts() {
    const { rows } = await owner.query<{
      external_uid: string;
      status: string;
      resolution: string | null;
      conflicting_stay_id: string | null;
    }>(
      `select external_uid, status::text, resolution, conflicting_stay_id
         from sync_conflict where ical_feed_id = $1 order by created_at`,
      [feedId],
    );
    return rows;
  }
  async function audits(action: string) {
    const { rows } = await owner.query<{ metadata: Record<string, unknown> }>(
      'select metadata from audit_log where tenant_id = $1 and action = $2',
      [tenantId, action],
    );
    return rows;
  }
  async function book(checkIn: string, checkOut: string) {
    return createDeskReservation(headers, slug, {
      guest: { name: 'Ana Local' },
      stays: [{ roomId: room.id, ratePlanId: plans[0]!.id, checkIn, checkOut, adults: 2 }],
    });
  }
  async function feed() {
    const { rows } = await owner.query<{
      last_sync_at: Date | null;
      last_success_at: Date | null;
      last_error: string | null;
    }>('select last_sync_at, last_success_at, last_error from ical_feed where id = $1', [feedId]);
    return rows[0]!;
  }
  async function staff(role: 'front_desk') {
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
  return {
    tenantId,
    slug,
    headers,
    room,
    feedId,
    deps,
    serve,
    blocks,
    conflicts,
    audits,
    book,
    feed,
    staff,
  };
}

describe('syncIcalFeed', () => {
  it('evento novo vira bloqueio EXTERNAL com ocupação ativa; repetir não muda nada', async () => {
    const h = await setup();
    h.serve(cal(['a@booking', '2034-03-10', '2034-03-13']));
    expect(await syncIcalFeed(h.tenantId, h.feedId, h.deps)).toEqual({
      ok: true,
      created: 1,
      updated: 0,
      removed: 0,
      conflicts: 0,
    });
    expect(await h.blocks()).toEqual([
      { external_uid: 'a@booking', start_date: '2034-03-10', end_date: '2034-03-13', active: true },
    ]);
    const { rows } = await owner.query<{ kind: string }>(
      'select kind::text from block where ical_feed_id = $1',
      [h.feedId],
    );
    expect(rows[0]!.kind).toBe('EXTERNAL');
    expect(await h.feed()).toMatchObject({
      last_sync_at: NOW,
      last_success_at: NOW,
      last_error: null,
    });
    // A reserva local nas mesmas noites é recusada.
    await expect(h.book('2034-03-11', '2034-03-12')).rejects.toThrow();

    expect(await syncIcalFeed(h.tenantId, h.feedId, h.deps)).toMatchObject({
      ok: true,
      created: 0,
      updated: 0,
      removed: 0,
    });
    expect(await h.blocks()).toHaveLength(1);
  });

  it('datas mudaram: o bloqueio é movido', async () => {
    const h = await setup();
    h.serve(cal(['a', '2034-03-10', '2034-03-13']));
    await syncIcalFeed(h.tenantId, h.feedId, h.deps);
    h.serve(cal(['a', '2034-03-12', '2034-03-15']));
    expect(await syncIcalFeed(h.tenantId, h.feedId, h.deps)).toMatchObject({ updated: 1 });
    expect(await h.blocks()).toEqual([
      { external_uid: 'a', start_date: '2034-03-12', end_date: '2034-03-15', active: true },
    ]);
    await h.book('2034-03-10', '2034-03-12');
  });

  it('evento sumiu: o bloqueio sai e as noites ficam livres', async () => {
    const h = await setup();
    h.serve(cal(['a', '2034-03-10', '2034-03-13']));
    await syncIcalFeed(h.tenantId, h.feedId, h.deps);
    h.serve(cal());
    expect(await syncIcalFeed(h.tenantId, h.feedId, h.deps)).toMatchObject({ removed: 1 });
    expect(await h.blocks()).toEqual([]);
    await h.book('2034-03-10', '2034-03-13');
  });

  it('STATUS:CANCELLED remove o bloqueio', async () => {
    const h = await setup();
    h.serve(cal(['a', '2034-03-10', '2034-03-13']));
    await syncIcalFeed(h.tenantId, h.feedId, h.deps);
    h.serve(cal(['a', '2034-03-10', '2034-03-13', 'STATUS:CANCELLED']));
    expect(await syncIcalFeed(h.tenantId, h.feedId, h.deps)).toMatchObject({ removed: 1 });
    expect(await h.blocks()).toEqual([]);
  });

  it('um bloqueio que já terminou fica, mesmo sumindo do calendário', async () => {
    const h = await setup();
    h.serve(cal(['passado', '2034-03-10', '2034-03-13']));
    await syncIcalFeed(h.tenantId, h.feedId, h.deps);
    h.serve(cal());
    const later = { ...h.deps, now: () => new Date('2034-03-20T15:00:00Z') };
    expect(await syncIcalFeed(h.tenantId, h.feedId, later)).toMatchObject({ removed: 0 });
    expect(await h.blocks()).toHaveLength(1);
  });

  it('noite já vendida aqui: conflito OPEN com a estadia, a reserva local intacta e um alerta só', async () => {
    const h = await setup();
    const { reservationId } = await h.book('2034-03-11', '2034-03-12');
    const { rows: stays } = await owner.query<{ id: string }>(
      'select id from stay where reservation_id = $1',
      [reservationId],
    );
    h.serve(cal(['choque', '2034-03-10', '2034-03-13'], ['livre', '2034-04-01', '2034-04-02']));
    expect(await syncIcalFeed(h.tenantId, h.feedId, h.deps)).toMatchObject({
      ok: true,
      created: 1,
      conflicts: 1,
    });
    expect(await h.conflicts()).toEqual([
      {
        external_uid: 'choque',
        status: 'OPEN',
        resolution: null,
        conflicting_stay_id: stays[0]!.id,
      },
    ]);
    expect((await h.blocks()).map((b) => b.external_uid)).toEqual(['livre']);
    const { rows: res } = await owner.query<{ status: string }>(
      'select status::text from reservation where id = $1',
      [reservationId],
    );
    expect(res[0]!.status).toBe('CONFIRMED');
    const alerts = await h.audits('ical.conflict');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.metadata).toMatchObject({ alert: true, externalUid: 'choque' });

    // De novo: ainda um conflito aberto e um alerta.
    expect(await syncIcalFeed(h.tenantId, h.feedId, h.deps)).toMatchObject({ conflicts: 1 });
    expect(await h.conflicts()).toHaveLength(1);
    expect(await h.audits('ical.conflict')).toHaveLength(1);
  });

  it('conflito que se resolve aqui: a próxima sincronização cria o bloqueio e fecha como SYNCED', async () => {
    const h = await setup();
    const { reservationId } = await h.book('2034-03-11', '2034-03-12');
    h.serve(cal(['choque', '2034-03-10', '2034-03-13']));
    await syncIcalFeed(h.tenantId, h.feedId, h.deps);
    // A recepção cancela a reserva local.
    await owner.query(
      `update room_occupancy set active = false
        where stay_id in (select id from stay where reservation_id = $1)`,
      [reservationId],
    );
    expect(await syncIcalFeed(h.tenantId, h.feedId, h.deps)).toMatchObject({
      created: 1,
      conflicts: 0,
    });
    expect(await h.conflicts()).toMatchObject([{ status: 'RESOLVED', resolution: 'SYNCED' }]);
    expect(await syncIcalFeed(h.tenantId, h.feedId, h.deps)).toMatchObject({ conflicts: 0 });
    expect(await h.conflicts()).toHaveLength(1);
  });

  it('evento em conflito que some do calendário: EVENT_REMOVED', async () => {
    const h = await setup();
    await h.book('2034-03-11', '2034-03-12');
    h.serve(cal(['choque', '2034-03-10', '2034-03-13']));
    await syncIcalFeed(h.tenantId, h.feedId, h.deps);
    h.serve(cal());
    await syncIcalFeed(h.tenantId, h.feedId, h.deps);
    expect(await h.conflicts()).toMatchObject([
      { status: 'RESOLVED', resolution: 'EVENT_REMOVED' },
    ]);
  });

  it('bloqueio que tenta mudar para noites ocupadas fica onde estava e abre conflito', async () => {
    const h = await setup();
    h.serve(cal(['a', '2034-03-10', '2034-03-12']));
    await syncIcalFeed(h.tenantId, h.feedId, h.deps);
    await h.book('2034-03-14', '2034-03-15');
    h.serve(cal(['a', '2034-03-13', '2034-03-16']));
    expect(await syncIcalFeed(h.tenantId, h.feedId, h.deps)).toMatchObject({ conflicts: 1 });
    expect(await h.blocks()).toEqual([
      { external_uid: 'a', start_date: '2034-03-10', end_date: '2034-03-12', active: true },
    ]);
    expect(await h.conflicts()).toMatchObject([{ external_uid: 'a', status: 'OPEN' }]);
  });

  it('falha no download: nada muda nos bloqueios, lastError gravado, lastSuccessAt mantido', async () => {
    const h = await setup();
    h.serve(cal(['a', '2034-03-10', '2034-03-13']));
    await syncIcalFeed(h.tenantId, h.feedId, h.deps);
    h.serve(new IcalFetchError('TIMEOUT'));
    const later = { ...h.deps, now: () => new Date(NOW.getTime() + 60_000) };
    expect(await syncIcalFeed(h.tenantId, h.feedId, later)).toMatchObject({
      ok: false,
      error: 'TIMEOUT',
    });
    expect(await h.blocks()).toHaveLength(1);
    expect(await h.feed()).toEqual({
      last_sync_at: new Date(NOW.getTime() + 60_000),
      last_success_at: NOW,
      last_error: 'TIMEOUT',
    });
  });

  it('página HTML com 200: NOT_ICAL e nada removido', async () => {
    const h = await setup();
    h.serve(cal(['a', '2034-03-10', '2034-03-13']));
    await syncIcalFeed(h.tenantId, h.feedId, h.deps);
    h.serve('<html><body>Manutenção</body></html>');
    expect(await syncIcalFeed(h.tenantId, h.feedId, h.deps)).toMatchObject({
      ok: false,
      error: 'NOT_ICAL',
    });
    expect(await h.blocks()).toHaveLength(1);
  });

  it('UID repetido no calendário: um bloqueio só', async () => {
    const h = await setup();
    h.serve(cal(['a', '2034-03-10', '2034-03-11'], ['a', '2034-03-20', '2034-03-22']));
    await syncIcalFeed(h.tenantId, h.feedId, h.deps);
    expect(await h.blocks()).toEqual([
      { external_uid: 'a', start_date: '2034-03-20', end_date: '2034-03-22', active: true },
    ]);
  });

  it('calendário de outro hotel: nada acontece', async () => {
    const a = await setup();
    const b = await setup();
    b.serve(cal(['a', '2034-03-10', '2034-03-13']));
    expect(await syncIcalFeed(a.tenantId, b.feedId, b.deps)).toMatchObject({
      ok: false,
      error: 'NOT_FOUND',
    });
    expect(await b.blocks()).toEqual([]);
  });
});

describe('syncFeedNow e syncTenantFeeds', () => {
  it('a recepção não sincroniza; duas vezes no mesmo minuto → RateLimitedError', async () => {
    const h = await setup();
    const desk = await h.staff('front_desk');
    await expect(syncFeedNow(desk, h.slug, { feedId: h.feedId }, h.deps)).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    h.serve(cal(['a', '2034-03-10', '2034-03-13']));
    expect(await syncFeedNow(h.headers, h.slug, { feedId: h.feedId }, h.deps)).toMatchObject({
      ok: true,
      created: 1,
    });
    await expect(
      syncFeedNow(h.headers, h.slug, { feedId: h.feedId }, h.deps),
    ).rejects.toBeInstanceOf(RateLimitedError);
  });

  it('a tentativa de outro hotel não consome a cota do dono do calendário', async () => {
    const a = await setup();
    const b = await setup();
    await expect(
      syncFeedNow(b.headers, b.slug, { feedId: a.feedId }, b.deps),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      syncFeedNow(a.headers, a.slug, { feedId: a.feedId }, a.deps),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      syncFeedNow(a.headers, a.slug, { feedId: a.feedId }, a.deps),
    ).rejects.toBeInstanceOf(RateLimitedError);
  });

  it('um calendário com erro não impede os outros do hotel', async () => {
    const h = await setup();
    const { feedId: second } = await addIcalFeed(h.headers, h.slug, {
      roomId: h.room.id,
      channel: 'AIRBNB',
      url: 'https://www.airbnb.com/calendar/ical/123.ics',
    });
    const failed: string[] = [];
    const processed = await syncTenantFeeds(
      h.tenantId,
      {
        now: () => NOW,
        fetch: async (url) => {
          if (url.includes('airbnb')) throw new Error('falha inesperada');
          return cal(['a', '2034-03-10', '2034-03-13']);
        },
      },
      (id) => failed.push(id),
    );
    expect(processed).toBe(1);
    expect(failed).toEqual([second]);
    expect(await h.blocks()).toHaveLength(1);
  });
});

describe('runIcalSync (job ical.sync)', () => {
  it('sincroniza os hotéis com calendário; um calendário com erro não para os outros', async () => {
    const a = await setup();
    const b = await setup();
    const ownerDb = {
      query: async () => ({ rows: [{ id: a.tenantId }, { id: b.tenantId }] }),
    } as unknown as OwnerQuery;
    const result = await runIcalSync(
      {
        now: () => NOW,
      },
      ownerDb,
      async (url) => {
        if (url.includes(a.slug)) throw new Error('falha inesperada');
        return cal(['a', '2034-03-10', '2034-03-13']);
      },
    );
    expect(result).toEqual({ feeds: 1, failed: 1 });
    expect(await a.blocks()).toEqual([]);
    expect(await b.blocks()).toHaveLength(1);
  });
});
