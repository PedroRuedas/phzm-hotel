import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { appUrl, ownerUrl } from '../setup/db';
import { createTenantAsOwner, deleteTenantAsOwner } from '../setup/factories';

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

async function hotel(): Promise<string> {
  const t = await createTenantAsOwner(owner, { slug: `mp-${randomUUID().slice(0, 8)}` });
  tenants.push(t.id);
  await owner.query(
    `insert into mp_connection (tenant_id, mp_user_id, live_mode, access_token_enc, expires_at, status, connected_by_user_id, updated_at)
     values ($1, '123', false, 'enc', now() + interval '1 day', 'CONNECTED', 'u1', now())`,
    [t.id],
  );
  await owner.query(
    `insert into webhook_event (id, tenant_id, request_id, data_id, topic) values (gen_random_uuid(), $1, 'r1', 'd1', 'payment')`,
    [t.id],
  );
  return t.id;
}

async function ownerState(tenantId: string, expires: string): Promise<string> {
  const state = randomUUID();
  await owner.query(
    `insert into oauth_state (state, tenant_id, user_id, code_verifier, expires_at)
     values ($1, $2, 'u1', 'verifier-xyz', ${expires})`,
    [state, tenantId],
  );
  return state;
}

beforeAll(async () => {
  owner = new pg.Client({ connectionString: ownerUrl() });
  app = new pg.Client({ connectionString: appUrl() });
  await owner.connect();
  await app.connect();
});

afterAll(async () => {
  for (const id of tenants) {
    await owner.query('delete from oauth_state where tenant_id = $1', [id]);
    await deleteTenantAsOwner(owner, id);
  }
  await owner.end();
  await app.end();
});

describe('Mercado Pago: isolamento por hotel', () => {
  it('mp_connection e webhook_event de outro hotel ficam invisíveis', async () => {
    const a = await hotel();
    const b = await hotel();
    const conn = await asTenant(a, (c) => c.query('select tenant_id from mp_connection'));
    expect(conn.rows.map((r) => r.tenant_id)).toEqual([a]);
    const ev = await asTenant(a, (c) => c.query('select tenant_id from webhook_event'));
    expect(ev.rows.map((r) => r.tenant_id)).toEqual([a]);
    const other = await asTenant(a, (c) =>
      c.query('select 1 from mp_connection where tenant_id = $1', [b]),
    );
    expect(other.rowCount).toBe(0);
  });

  it('o hotel A não grava linha de B (WITH CHECK)', async () => {
    const a = await hotel();
    const b = await hotel();
    await expect(
      asTenant(a, (c) =>
        c.query(
          `insert into webhook_event (id, tenant_id, request_id, data_id, topic) values (gen_random_uuid(), $1, 'x', 'y', 'payment')`,
          [b],
        ),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it('webhook_event é único por (hotel, provedor, request_id, data_id)', async () => {
    const a = await hotel();
    await expect(
      owner.query(
        `insert into webhook_event (id, tenant_id, request_id, data_id, topic) values (gen_random_uuid(), $1, 'r1', 'd1', 'payment')`,
        [a],
      ),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('payment: refund_of_payment_id só aponta para pagamento do mesmo hotel', async () => {
    const a = await hotel();
    const b = await hotel();
    async function reservationOf(tenantId: string): Promise<string> {
      const guest = randomUUID();
      await owner.query(`insert into guest (id, tenant_id, name) values ($1, $2, 'H')`, [
        guest,
        tenantId,
      ]);
      const res = randomUUID();
      await owner.query(
        `insert into reservation (id, tenant_id, code, guest_id, channel, status, total, deposit_amount, policy_snapshot)
         values ($1, $2, 'ABCDEF', $3, 'DIRECT', 'PENDING', 1000, 0, '{}'::jsonb)`,
        [res, tenantId, guest],
      );
      return res;
    }
    const resA = await reservationOf(a);
    const resB = await reservationOf(b);
    const payB = randomUUID();
    await owner.query(
      `insert into payment (id, tenant_id, reservation_id, kind, method, amount, status)
       values ($1, $2, $3, 'DEPOSIT', 'PIX_MP', 500, 'APPROVED')`,
      [payB, b, resB],
    );
    // A reserva é do hotel A (a FK da reserva passa); só a FK do pagamento original falha.
    await expect(
      owner.query(
        `insert into payment (id, tenant_id, reservation_id, kind, method, amount, status, refund_of_payment_id)
         values ($1, $2, $3, 'REFUND', 'PIX_MP', 500, 'PENDING', $4)`,
        [randomUUID(), a, resA, payB],
      ),
    ).rejects.toMatchObject({
      code: '23503',
      constraint: 'payment_tenant_id_refund_of_payment_id_fkey',
    });
    // Do mesmo hotel, a mesma ligação é aceita.
    const payA = randomUUID();
    await owner.query(
      `insert into payment (id, tenant_id, reservation_id, kind, method, amount, status)
       values ($1, $2, $3, 'DEPOSIT', 'PIX_MP', 500, 'APPROVED')`,
      [payA, a, resA],
    );
    await owner.query(
      `insert into payment (id, tenant_id, reservation_id, kind, method, amount, status, refund_of_payment_id)
       values ($1, $2, $3, 'REFUND', 'PIX_MP', 500, 'PENDING', $4)`,
      [randomUUID(), a, resA, payA],
    );
  });
});

describe('consume_oauth_state', () => {
  it('devolve a linha uma vez e depois nada', async () => {
    const a = await hotel();
    const state = await ownerState(a, `now() + interval '10 minutes'`);
    // Sem contexto de hotel: o callback ainda não sabe quem é.
    const first = await app.query('select * from public.consume_oauth_state($1)', [state]);
    expect(first.rows).toEqual([{ tenant_id: a, user_id: 'u1', code_verifier: 'verifier-xyz' }]);
    const second = await app.query('select * from public.consume_oauth_state($1)', [state]);
    expect(second.rowCount).toBe(0);
  });

  it('um state expirado não devolve nada', async () => {
    const a = await hotel();
    const state = await ownerState(a, `now() - interval '1 second'`);
    const r = await app.query('select * from public.consume_oauth_state($1)', [state]);
    expect(r.rowCount).toBe(0);
  });

  it('state desconhecido não devolve nada', async () => {
    const r = await app.query('select * from public.consume_oauth_state($1)', ['nao-existe']);
    expect(r.rowCount).toBe(0);
  });

  it('oauth_state não é legível direto pela aplicação sem contexto', async () => {
    const a = await hotel();
    await ownerState(a, `now() + interval '10 minutes'`);
    const r = await app.query('select 1 from oauth_state');
    expect(r.rowCount).toBe(0);
  });
});
