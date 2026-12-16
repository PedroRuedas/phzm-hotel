import { createHash, randomUUID } from 'node:crypto';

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

const TABLES = ['folio_item', 'housekeeping_event', 'pre_checkin'];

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

/** Hotel com quarto, hóspede, reserva e uma linha em cada tabela nova. */
async function hotel() {
  const t = await createTenantAsOwner(owner, { slug: `f5a-${randomUUID().slice(0, 8)}` });
  tenants.push(t.id);
  const type = await createRoomTypeAsOwner(owner, t.id);
  const room = await createRoomAsOwner(owner, t.id, type.id);
  const guestId = randomUUID();
  await owner.query(`insert into guest (id, tenant_id, name) values ($1, $2, 'Hóspede')`, [
    guestId,
    t.id,
  ]);
  const reservationId = randomUUID();
  await owner.query(
    `insert into reservation (id, tenant_id, code, guest_id, channel, status, total, policy_snapshot)
     values ($1, $2, $3, $4, 'DESK', 'CONFIRMED', 10000, '{}')`,
    [reservationId, t.id, randomUUID().slice(0, 6).toUpperCase(), guestId],
  );
  await owner.query(
    `insert into folio_item (id, tenant_id, reservation_id, description, quantity, unit_price, amount, created_by)
     values (gen_random_uuid(), $1, $2, 'Água', 2, 500, 1000, 'u1')`,
    [t.id, reservationId],
  );
  await owner.query(
    `insert into housekeeping_event (id, tenant_id, room_id, "from", "to", source)
     values (gen_random_uuid(), $1, $2, 'CLEAN', 'DIRTY', 'CHECKOUT')`,
    [t.id, room.id],
  );
  const tokenHash = createHash('sha256').update(randomUUID()).digest('hex');
  await owner.query(
    `insert into pre_checkin (id, tenant_id, reservation_id, token_hash, expires_at)
     values (gen_random_uuid(), $1, $2, $3, now() + interval '7 days')`,
    [t.id, reservationId, tokenHash],
  );
  return { tenantId: t.id, roomId: room.id, reservationId, tokenHash };
}

beforeAll(async () => {
  owner = new pg.Client({ connectionString: ownerUrl() });
  app = new pg.Client({ connectionString: appUrl() });
  await owner.connect();
  await app.connect();
});

afterAll(async () => {
  for (const id of tenants) await deleteTenantAsOwner(owner, id);
  await owner.end();
  await app.end();
});

describe('Fase 5A: tabelas novas, RLS e função de pré-check-in', () => {
  it('as três tabelas têm RLS ENABLE e FORCE e a política tenant_isolation', async () => {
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
        where c.relname = any($1) and c.relkind = 'r'
        order by c.relname`,
      [TABLES],
    );
    expect(rows).toEqual(
      TABLES.slice()
        .sort()
        .map((relname) => ({
          relname,
          relrowsecurity: true,
          relforcerowsecurity: true,
          policies: 1,
        })),
    );
  });

  it('um hotel não lê linhas das tabelas novas de outro hotel', async () => {
    const a = await hotel();
    await hotel();
    for (const table of TABLES) {
      const { rows } = await asTenant(a.tenantId, (c) =>
        c.query<{ tenant_id: string }>(`select tenant_id from ${table}`),
      );
      expect(rows.map((r) => r.tenant_id)).toEqual([a.tenantId]);
    }
  });

  it('inserir com o id de outro hotel é recusado pela RLS (42501)', async () => {
    const a = await hotel();
    const b = await hotel();
    const inserts: [string, string[]][] = [
      [
        `insert into folio_item (id, tenant_id, reservation_id, description, quantity, unit_price, amount, created_by)
         values (gen_random_uuid(), $1, $2, 'x', 1, 1, 1, 'u')`,
        [b.tenantId, b.reservationId],
      ],
      [
        `insert into housekeeping_event (id, tenant_id, room_id, "from", "to", source)
         values (gen_random_uuid(), $1, $2, 'CLEAN', 'DIRTY', 'MANUAL')`,
        [b.tenantId, b.roomId],
      ],
      [
        `insert into pre_checkin (id, tenant_id, reservation_id, token_hash, expires_at)
         values (gen_random_uuid(), $1, $2, 'h-' || gen_random_uuid(), now())`,
        [b.tenantId, b.reservationId],
      ],
    ];
    for (const [sql, params] of inserts) {
      await expect(asTenant(a.tenantId, (c) => c.query(sql, params))).rejects.toMatchObject({
        code: '42501',
      });
    }
  });

  it('o consumo só aponta para reserva do mesmo hotel (FK composta)', async () => {
    const a = await hotel();
    const b = await hotel();
    await expect(
      owner.query(
        `insert into folio_item (id, tenant_id, reservation_id, description, quantity, unit_price, amount, created_by)
         values (gen_random_uuid(), $1, $2, 'x', 1, 1, 1, 'u')`,
        [a.tenantId, b.reservationId],
      ),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('uma reserva tem no máximo um pré-check-in e o hash é único', async () => {
    const a = await hotel();
    await expect(
      owner.query(
        `insert into pre_checkin (id, tenant_id, reservation_id, token_hash, expires_at)
         values (gen_random_uuid(), $1, $2, 'outro', now())`,
        [a.tenantId, a.reservationId],
      ),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('precheckin_lookup devolve hotel, reserva e prazos, e nada para hash desconhecido', async () => {
    const a = await hotel();
    const found = await app.query('select * from public.precheckin_lookup($1)', [a.tokenHash]);
    expect(found.rows).toHaveLength(1);
    expect(found.rows[0]).toMatchObject({
      tenant_id: a.tenantId,
      reservation_id: a.reservationId,
      submitted_at: null,
    });
    expect(Object.keys(found.rows[0]).sort()).toEqual([
      'expires_at',
      'reservation_id',
      'submitted_at',
      'tenant_id',
    ]);
    const none = await app.query('select * from public.precheckin_lookup($1)', ['nao-existe']);
    expect(none.rowCount).toBe(0);
  });

  it('o papel da aplicação não lê pre_checkin sem contexto de hotel', async () => {
    await hotel();
    const r = await app.query('select 1 from pre_checkin');
    expect(r.rowCount).toBe(0);
  });

  it('payment.approved_at existe e as colunas novas de guest e reservation são anuláveis', async () => {
    const { rows } = await owner.query<{ table_name: string; column_name: string; n: string }>(
      `select table_name, column_name, is_nullable as n from information_schema.columns
        where (table_name = 'payment' and column_name = 'approved_at')
           or (table_name = 'guest' and column_name in ('social_name','document_number_enc','birth_date','anonymized_at'))
           or (table_name = 'reservation' and column_name in ('travel_reason','pending_balance','pending_reason'))`,
    );
    expect(rows).toHaveLength(8);
    expect(rows.every((r) => r.n === 'YES')).toBe(true);
  });
});
