import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { appUrl, ownerUrl } from '../setup/db';
import { createTenantAsOwner, deleteTenantAsOwner } from '../setup/factories';

let owner: pg.Client;
let app: pg.Client;
const tenants: string[] = [];

type Hotel = { id: string; guestId: string };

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

async function hotel(): Promise<Hotel> {
  const t = await createTenantAsOwner(owner, { slug: `bk-${randomUUID().slice(0, 8)}` });
  tenants.push(t.id);
  const guestId = randomUUID();
  await owner.query(`insert into guest (id, tenant_id, name) values ($1, $2, 'H')`, [
    guestId,
    t.id,
  ]);
  return { id: t.id, guestId };
}

async function reservation(
  h: Hotel,
  cols: { total?: number; deposit?: number; token?: string | null } = {},
): Promise<string> {
  const id = randomUUID();
  await owner.query(
    `insert into reservation (id, tenant_id, code, guest_id, channel, status, total, deposit_amount, public_token, policy_snapshot)
     values ($1, $2, $3, $4, 'DIRECT', 'PENDING', $5, $6, $7, '{}'::jsonb)`,
    [
      id,
      h.id,
      id.slice(0, 6).toUpperCase(),
      h.guestId,
      cols.total ?? 10000,
      cols.deposit ?? 0,
      cols.token ?? null,
    ],
  );
  return id;
}

function refund(h: { id: string }, reservationId: string, status = 'PENDING', amount = 100) {
  return owner.query(
    `insert into refund_request (id, tenant_id, reservation_id, amount, reason, status, requested_by_user_id)
     values ($1, $2, $3, $4, 'motivo', $5, 'user-1')`,
    [randomUUID(), h.id, reservationId, amount, status],
  );
}

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  app = new pg.Client(appUrl());
  await owner.connect();
  await app.connect();
});

afterAll(async () => {
  for (const id of tenants) await deleteTenantAsOwner(owner, id);
  await owner.end();
  await app.end();
});

describe('esquema da reserva direta', () => {
  it('deposit_amount tem default 0 e não passa do total', async () => {
    const h = await hotel();
    const id = await reservation(h);
    const { rows } = await owner.query('select deposit_amount from reservation where id = $1', [
      id,
    ]);
    expect(rows[0].deposit_amount).toBe(0);
    await expect(reservation(h, { total: 10000, deposit: 10001 })).rejects.toMatchObject({
      code: '23514',
    });
    await expect(reservation(h, { deposit: -1 })).rejects.toMatchObject({ code: '23514' });
    await reservation(h, { total: 10000, deposit: 10000 });
  });

  it('public_token duplicado dá 23505, nulos repetem', async () => {
    const h = await hotel();
    const token = `tok-${randomUUID()}`;
    await reservation(h, { token });
    await expect(reservation(h, { token })).rejects.toMatchObject({ code: '23505' });
    await reservation(h);
    await reservation(h);
  });

  it('só um refund_request PENDING por reserva', async () => {
    const h = await hotel();
    const r = await reservation(h);
    await refund(h, r);
    await expect(refund(h, r)).rejects.toMatchObject({ code: '23505' });
    await refund(h, r, 'REJECTED');
    await refund(h, r, 'APPROVED');
  });

  it('refund_request.amount precisa ser > 0', async () => {
    const h = await hotel();
    const r = await reservation(h);
    await expect(refund(h, r, 'PENDING', 0)).rejects.toMatchObject({ code: '23514' });
  });

  it('refund_request tem RLS: outro hotel não enxerga nem insere', async () => {
    const a = await hotel();
    const b = await hotel();
    const r = await reservation(a);
    await refund(a, r);
    const seenByB = await asTenant(b.id, (c) =>
      c.query('select 1 from refund_request where reservation_id = $1', [r]),
    );
    expect(seenByB.rowCount).toBe(0);
    const seenByA = await asTenant(a.id, (c) =>
      c.query('select 1 from refund_request where reservation_id = $1', [r]),
    );
    expect(seenByA.rowCount).toBe(1);
    await expect(
      asTenant(b.id, (c) =>
        c.query(
          `insert into refund_request (id, tenant_id, reservation_id, amount, reason, requested_by_user_id)
           values ($1, $2, $3, 100, 'x', 'u')`,
          [randomUUID(), a.id, r],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('guest e reservation guardam o consentimento', async () => {
    const h = await hotel();
    await owner.query(
      `update guest set consent_version = '2026-12-07', consent_at = now() where id = $1`,
      [h.guestId],
    );
    const id = await reservation(h);
    await owner.query(
      `update reservation set consent_version = '2026-12-07', consent_at = now() where id = $1`,
      [id],
    );
    const { rows } = await owner.query(
      'select consent_version, consent_at from reservation where id = $1',
      [id],
    );
    expect(rows[0].consent_version).toBe('2026-12-07');
    expect(rows[0].consent_at).toBeInstanceOf(Date);
    const guest = await owner.query('select consent_version, consent_at from guest where id = $1', [
      h.guestId,
    ]);
    expect(guest.rows[0].consent_version).toBe('2026-12-07');
    expect(guest.rows[0].consent_at).toBeInstanceOf(Date);
  });
});
