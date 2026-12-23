import { randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createRoomType } from '@/modules/inventory/inventory';
import {
  EncryptionNotConfiguredError,
  IcalFeedExistsError,
  addIcalFeed,
  exportTokenHash,
  getRoomCalendars,
  removeIcalFeed,
  rotateExportToken,
} from '@/modules/ical/feeds';
import { createDeskReservation } from '@/modules/reservations/desk';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { ForbiddenError, NotFoundError } from '@/server/auth/errors';
import { db } from '@/server/db/client';

import { signInHeaders } from '../setup/auth';
import { appUrl, ownerUrl } from '../setup/db';
import { createRoomAsOwner } from '../setup/factories';

const KEY = randomBytes(32).toString('base64');
process.env.PAYMENTS_ENCRYPTION_KEY = KEY;
const PASSWORD = 'senha-super-segura';
const URL_A = 'https://admin.booking.com/hotel/hoteladmin/ical.html?t=segredo-1234';
let owner: pg.Client;
let app: pg.Client;

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  app = new pg.Client(appUrl());
  await owner.connect();
  await app.connect();
});

afterAll(async () => {
  await owner.end();
  await app.end();
  await db.$disconnect();
});

async function setup() {
  const slug = `ical-f-${randomUUID().slice(0, 8)}`;
  const { tenantId } = await registerHotel({
    acceptTerms: true,
    ownerName: 'Maria Souza',
    email: `${slug}@example.com`,
    password: PASSWORD,
    hotelName: 'Pousada Calendário',
    slug,
  });
  const headers = await signInHeaders(`${slug}@example.com`, PASSWORD);
  async function staff(role: 'manager' | 'front_desk' | 'housekeeping') {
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
  return { tenantId, slug, headers, staff, room, ratePlanId: plans[0]!.id };
}

describe('calendários do quarto', () => {
  it('cadastra e lista mostrando só o domínio, nunca o caminho ou a query', async () => {
    const h = await setup();
    const { feedId } = await addIcalFeed(h.headers, h.slug, {
      roomId: h.room.id,
      channel: 'BOOKING',
      url: URL_A,
    });
    const view = await getRoomCalendars(h.headers, h.slug, h.room.id);
    expect(view.room).toEqual({ id: h.room.id, name: '101' });
    expect(view.feeds).toEqual([
      {
        id: feedId,
        channel: 'BOOKING',
        host: 'admin.booking.com',
        lastSyncAt: null,
        lastSuccessAt: null,
        lastError: null,
        stale: false,
      },
    ]);
    expect(JSON.stringify(view)).not.toContain('segredo-1234');
    expect(JSON.stringify(view)).not.toContain('hoteladmin');
    const { rows } = await owner.query<{ url_enc: string }>(
      'select url_enc from ical_feed where id = $1',
      [feedId],
    );
    expect(rows[0]!.url_enc).not.toContain('booking');
    const audit = await owner.query<{ metadata: Record<string, unknown> }>(
      `select metadata from audit_log where entity_id = $1 and action = 'ical.feed_added'`,
      [feedId],
    );
    expect(audit.rows[0]!.metadata).toEqual({
      roomId: h.room.id,
      channel: 'BOOKING',
      host: 'admin.booking.com',
    });
  });

  it('o mesmo link (host com outra caixa) no mesmo quarto → IcalFeedExistsError', async () => {
    const h = await setup();
    await addIcalFeed(h.headers, h.slug, { roomId: h.room.id, channel: 'BOOKING', url: URL_A });
    await expect(
      addIcalFeed(h.headers, h.slug, {
        roomId: h.room.id,
        channel: 'BOOKING',
        url: URL_A.replace('admin.booking.com', 'ADMIN.Booking.com'),
      }),
    ).rejects.toBeInstanceOf(IcalFeedExistsError);
  });

  it('URL inválida é recusada', async () => {
    const h = await setup();
    await expect(
      addIcalFeed(h.headers, h.slug, { roomId: h.room.id, channel: 'OTHER', url: 'ftp://x/a' }),
    ).rejects.toMatchObject({ code: 'INVALID_URL' });
  });

  it('quarto de outro hotel → NotFoundError', async () => {
    const a = await setup();
    const b = await setup();
    await expect(
      addIcalFeed(a.headers, a.slug, { roomId: b.room.id, channel: 'BOOKING', url: URL_A }),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(getRoomCalendars(a.headers, a.slug, b.room.id)).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  it('a recepção vê, mas não cadastra, remove nem gera link; a governança nem vê', async () => {
    const h = await setup();
    const { feedId } = await addIcalFeed(h.headers, h.slug, {
      roomId: h.room.id,
      channel: 'BOOKING',
      url: URL_A,
    });
    const desk = await h.staff('front_desk');
    const view = await getRoomCalendars(desk, h.slug, h.room.id);
    expect(view.canManage).toBe(false);
    expect(view.feeds).toHaveLength(1);
    await expect(
      addIcalFeed(desk, h.slug, { roomId: h.room.id, channel: 'AIRBNB', url: URL_A + '2' }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    await expect(removeIcalFeed(desk, h.slug, { feedId })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(
      rotateExportToken(desk, h.slug, { roomId: h.room.id, channel: 'AIRBNB' }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    const housekeeping = await h.staff('housekeeping');
    await expect(getRoomCalendars(housekeeping, h.slug, h.room.id)).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    const manager = await h.staff('manager');
    expect((await getRoomCalendars(manager, h.slug, h.room.id)).canManage).toBe(true);
  });

  it('remover o calendário libera as noites e apaga os conflitos dele', async () => {
    const h = await setup();
    const { feedId } = await addIcalFeed(h.headers, h.slug, {
      roomId: h.room.id,
      channel: 'BOOKING',
      url: URL_A,
    });
    const blockId = randomUUID();
    await owner.query(
      `insert into block (id, tenant_id, room_id, kind, start_date, end_date, external_uid, ical_feed_id)
       values ($1, $2, $3, 'EXTERNAL', '2034-03-10', '2034-03-12', 'uid-1', $4)`,
      [blockId, h.tenantId, h.room.id, feedId],
    );
    await owner.query(
      `insert into room_occupancy (id, tenant_id, room_id, start_date, end_date, kind, block_id)
       values (gen_random_uuid(), $1, $2, '2034-03-10', '2034-03-12', 'BLOCK', $3)`,
      [h.tenantId, h.room.id, blockId],
    );
    await owner.query(
      `insert into sync_conflict (id, tenant_id, ical_feed_id, external_uid, start_date, end_date)
       values (gen_random_uuid(), $1, $2, 'uid-2', '2034-04-01', '2034-04-02')`,
      [h.tenantId, feedId],
    );
    const stay = {
      roomId: h.room.id,
      ratePlanId: h.ratePlanId,
      checkIn: '2034-03-10',
      checkOut: '2034-03-12',
      adults: 2,
    };
    await expect(
      createDeskReservation(h.headers, h.slug, { guest: { name: 'Ana' }, stays: [stay] }),
    ).rejects.toThrow();

    await removeIcalFeed(h.headers, h.slug, { feedId });

    await createDeskReservation(h.headers, h.slug, { guest: { name: 'Ana' }, stays: [stay] });
    const conflicts = await owner.query<{ status: string; resolution: string }>(
      'select status::text, resolution from sync_conflict where ical_feed_id = $1',
      [feedId],
    );
    // Os conflitos saem com o calendário (FK); o histórico fica na auditoria.
    expect(conflicts.rows).toEqual([]);
    const feeds = await owner.query('select 1 from ical_feed where id = $1', [feedId]);
    expect(feeds.rowCount).toBe(0);
    const audit = await owner.query(
      `select 1 from audit_log where entity_id = $1 and action = 'ical.feed_removed'`,
      [feedId],
    );
    expect(audit.rowCount).toBe(1);
  });

  it('o dono ganha um link por canal na primeira visita; girar o link mata o antigo', async () => {
    const h = await setup();
    const view = await getRoomCalendars(h.headers, h.slug, h.room.id);
    expect(view.exports.map((e) => e.channel)).toEqual(['BOOKING', 'AIRBNB', 'OTHER']);
    for (const link of view.exports) {
      expect(link.url).toMatch(/\/ical\/[A-Za-z0-9_-]{43}\.ics$/);
    }
    const again = await getRoomCalendars(h.headers, h.slug, h.room.id);
    expect(again.exports).toEqual(view.exports);

    const old = view.exports.find((e) => e.channel === 'AIRBNB')!;
    const oldToken = /\/ical\/(.+)\.ics$/.exec(old.url)![1]!;
    const lookup = (token: string) =>
      app.query('select * from public.ical_export_lookup($1)', [exportTokenHash(token)]);
    expect((await lookup(oldToken)).rows).toEqual([
      { tenant_id: h.tenantId, room_id: h.room.id, channel: 'AIRBNB' },
    ]);

    const { url } = await rotateExportToken(h.headers, h.slug, {
      roomId: h.room.id,
      channel: 'AIRBNB',
    });
    expect(url).not.toBe(old.url);
    expect((await lookup(oldToken)).rowCount).toBe(0);
    const newToken = /\/ical\/(.+)\.ics$/.exec(url)![1]!;
    expect((await lookup(newToken)).rowCount).toBe(1);
    const audit = await owner.query(
      `select 1 from audit_log where tenant_id = $1 and action = 'ical.export_rotated'`,
      [h.tenantId],
    );
    expect(audit.rowCount).toBe(1);
  });

  it('no suspenso, o dono lê os calendários sem criar links de exportação', async () => {
    const h = await setup();
    const { feedId } = await addIcalFeed(h.headers, h.slug, {
      roomId: h.room.id,
      channel: 'BOOKING',
      url: URL_A,
    });
    const setStatus = (status: string) =>
      owner.query('update tenant set status = $2::tenant_status where id = $1', [
        h.tenantId,
        status,
      ]);
    await setStatus('SUSPENDED');
    const view = await getRoomCalendars(h.headers, h.slug, h.room.id);
    expect(view.feeds).toMatchObject([{ id: feedId }]);
    expect(view.exports).toEqual([]);
    const tokens = () =>
      owner.query(
        'select channel, token_hash from ical_export_token where tenant_id = $1 order by channel',
        [h.tenantId],
      );
    expect((await tokens()).rowCount).toBe(0);

    await setStatus('ACTIVE');
    const active = await getRoomCalendars(h.headers, h.slug, h.room.id);
    expect(active.exports).toHaveLength(3);
    // Mesmo que falte um canal, a leitura suspensa não completa os links.
    await owner.query("delete from ical_export_token where tenant_id = $1 and channel = 'OTHER'", [
      h.tenantId,
    ]);
    const existing = (await tokens()).rows;
    await setStatus('SUSPENDED');
    expect((await getRoomCalendars(h.headers, h.slug, h.room.id)).exports).toEqual(
      active.exports.filter((link) => link.channel !== 'OTHER'),
    );
    expect((await tokens()).rows).toEqual(existing);
  });

  it('a recepção não cria links; vê os que já existem', async () => {
    const h = await setup();
    const desk = await h.staff('front_desk');
    expect((await getRoomCalendars(desk, h.slug, h.room.id)).exports).toEqual([]);
    await getRoomCalendars(h.headers, h.slug, h.room.id);
    expect((await getRoomCalendars(desk, h.slug, h.room.id)).exports).toHaveLength(3);
  });

  it('calendário desatualizado: só depois da primeira tentativa e com mais de 2 h sem sucesso', async () => {
    const h = await setup();
    const { feedId } = await addIcalFeed(h.headers, h.slug, {
      roomId: h.room.id,
      channel: 'BOOKING',
      url: URL_A,
    });
    const now = new Date('2034-01-01T12:00:00Z');
    const at = (ms: number) => ({ now: () => new Date(now.getTime() + ms) });
    await owner.query('update ical_feed set created_at = $2 where id = $1', [feedId, now]);
    expect((await getRoomCalendars(h.headers, h.slug, h.room.id, at(0))).feeds[0]!.stale).toBe(
      false,
    );
    await owner.query(
      `update ical_feed set last_sync_at = $2, last_error = 'TIMEOUT' where id = $1`,
      [feedId, now],
    );
    // Falhou e nunca teve sucesso: desatualizado 2 h depois do cadastro.
    expect((await getRoomCalendars(h.headers, h.slug, h.room.id, at(0))).feeds[0]!.stale).toBe(
      false,
    );
    const twoHours = 2 * 3600_000;
    expect(
      (await getRoomCalendars(h.headers, h.slug, h.room.id, at(twoHours + 60_000))).feeds[0]!.stale,
    ).toBe(true);
    await owner.query(`update ical_feed set last_success_at = $2 where id = $1`, [feedId, now]);
    expect(
      (await getRoomCalendars(h.headers, h.slug, h.room.id, at(twoHours))).feeds[0]!.stale,
    ).toBe(false);
    expect(
      (await getRoomCalendars(h.headers, h.slug, h.room.id, at(twoHours + 60_000))).feeds[0]!.stale,
    ).toBe(true);
  });

  it('sem PAYMENTS_ENCRYPTION_KEY: encryptionReady false e cadastro recusado', async () => {
    const h = await setup();
    delete process.env.PAYMENTS_ENCRYPTION_KEY;
    try {
      const view = await getRoomCalendars(h.headers, h.slug, h.room.id);
      expect(view.encryptionReady).toBe(false);
      expect(view.exports).toEqual([]);
      await expect(
        addIcalFeed(h.headers, h.slug, { roomId: h.room.id, channel: 'BOOKING', url: URL_A }),
      ).rejects.toBeInstanceOf(EncryptionNotConfiguredError);
    } finally {
      process.env.PAYMENTS_ENCRYPTION_KEY = KEY;
    }
  });
});
