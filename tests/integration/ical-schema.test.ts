import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { appUrl, ownerUrl } from '../setup/db';
import {
  createRoomAsOwner,
  createRoomTypeAsOwner,
  createTenantAsOwner,
  deleteTenantAsOwner,
} from '../setup/factories';

let owner: pg.Client;
let app: pg.Client;
const tenants: string[] = [];

async function asTenant<T>(tenantId: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  await app.query('begin');
  try {
    await app.query(`select set_config('app.tenant_id', $1, true)`, [tenantId]);
    const r = await fn(app);
    await app.query('commit');
    return r;
  } catch (err) {
    await app.query('rollback');
    throw err;
  }
}

/** Hotel com um quarto, um calendário importado, um link de exportação e um conflito. */
async function hotel() {
  const t = await createTenantAsOwner(owner, { slug: `ical-${randomUUID().slice(0, 8)}` });
  tenants.push(t.id);
  const type = await createRoomTypeAsOwner(owner, t.id);
  const room = await createRoomAsOwner(owner, t.id, type.id);
  const feedId = randomUUID();
  await owner.query(
    `insert into ical_feed (id, tenant_id, room_id, channel, url_enc, url_host, url_hash, created_by_user_id)
     values ($1, $2, $3, 'BOOKING', 'enc', 'admin.booking.com', $4, 'u1')`,
    [feedId, t.id, room.id, randomUUID()],
  );
  const tokenHash = randomUUID();
  await owner.query(
    `insert into ical_export_token (id, tenant_id, room_id, channel, token_enc, token_hash)
     values (gen_random_uuid(), $1, $2, 'AIRBNB', 'enc', $3)`,
    [t.id, room.id, tokenHash],
  );
  await owner.query(
    `insert into sync_conflict (id, tenant_id, ical_feed_id, external_uid, start_date, end_date, status)
     values (gen_random_uuid(), $1, $2, 'uid-1', '2034-01-10', '2034-01-12', 'OPEN')`,
    [t.id, feedId],
  );
  return { tenantId: t.id, roomId: room.id, feedId, tokenHash };
}

beforeAll(async () => {
  owner = new pg.Client({ connectionString: ownerUrl() });
  app = new pg.Client({ connectionString: appUrl() });
  await owner.connect();
  await app.connect();
});

afterAll(async () => {
  for (const id of tenants) {
    for (const table of ['sync_conflict', 'ical_export_token', 'block', 'ical_feed']) {
      await owner.query(`delete from ${table} where tenant_id = $1`, [id]);
    }
    await deleteTenantAsOwner(owner, id);
  }
  await owner.end();
  await app.end();
});

describe('iCal: estrutura e isolamento', () => {
  it('as três tabelas novas têm RLS ENABLE e FORCE e a política tenant_isolation', async () => {
    const { rows } = await owner.query<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
      policies: number;
    }>(
      `select c.relname, c.relrowsecurity, c.relforcerowsecurity,
              (select count(*)::int from pg_policies p
                where p.tablename = c.relname and p.policyname = 'tenant_isolation') as policies
         from pg_class c
        where c.relname in ('ical_feed', 'ical_export_token', 'sync_conflict')
        order by c.relname`,
    );
    expect(rows).toEqual([
      {
        relname: 'ical_export_token',
        relrowsecurity: true,
        relforcerowsecurity: true,
        policies: 1,
      },
      { relname: 'ical_feed', relrowsecurity: true, relforcerowsecurity: true, policies: 1 },
      { relname: 'sync_conflict', relrowsecurity: true, relforcerowsecurity: true, policies: 1 },
    ]);
  });

  it('um hotel não lê ical_feed, ical_export_token nem sync_conflict de outro', async () => {
    const a = await hotel();
    await hotel();
    for (const table of ['ical_feed', 'ical_export_token', 'sync_conflict']) {
      const { rows } = await asTenant(a.tenantId, (c) =>
        c.query<{ tenant_id: string }>(`select tenant_id from ${table}`),
      );
      expect(rows.map((r) => r.tenant_id)).toEqual([a.tenantId]);
    }
  });

  it('dois conflitos OPEN para o mesmo uid do mesmo feed → 23505; um RESOLVED e um OPEN convivem', async () => {
    const a = await hotel();
    const insert = (status: string) =>
      owner.query(
        `insert into sync_conflict (id, tenant_id, ical_feed_id, external_uid, start_date, end_date, status)
         values (gen_random_uuid(), $1, $2, 'uid-1', '2034-01-10', '2034-01-12', $3)`,
        [a.tenantId, a.feedId, status],
      );
    await expect(insert('OPEN')).rejects.toMatchObject({ code: '23505' });
    await insert('RESOLVED');
  });

  it('o bloco importado só aponta para um calendário do mesmo hotel', async () => {
    const a = await hotel();
    const b = await hotel();
    await expect(
      owner.query(
        `insert into block (id, tenant_id, room_id, kind, start_date, end_date, external_uid, ical_feed_id)
         values (gen_random_uuid(), $1, $2, 'EXTERNAL', '2034-02-01', '2034-02-02', 'x', $3)`,
        [a.tenantId, a.roomId, b.feedId],
      ),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('ical_export_lookup devolve só tenant_id, room_id e channel, e nada para hash desconhecido', async () => {
    const a = await hotel();
    const found = await app.query('select * from public.ical_export_lookup($1)', [a.tokenHash]);
    expect(found.rows).toEqual([{ tenant_id: a.tenantId, room_id: a.roomId, channel: 'AIRBNB' }]);
    const none = await app.query('select * from public.ical_export_lookup($1)', ['nao-existe']);
    expect(none.rowCount).toBe(0);
  });

  it('o papel da aplicação não lê ical_export_token de outro hotel nem pelo hash', async () => {
    const a = await hotel();
    const b = await hotel();
    const r = await asTenant(a.tenantId, (c) =>
      c.query('select 1 from ical_export_token where token_hash = $1', [b.tokenHash]),
    );
    expect(r.rowCount).toBe(0);
    const noContext = await app.query('select 1 from ical_export_token');
    expect(noContext.rowCount).toBe(0);
  });
});
