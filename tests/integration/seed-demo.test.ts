import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { seedDemo } from '@/modules/demo/seed-demo';

import { ownerUrl } from '../setup/db';
import { deleteTenantBySlugAsOwner } from '../setup/factories';

const TABLES = [
  'room_type',
  'room',
  'rate_plan',
  'price_rule',
  'holiday',
  'guest',
  'reservation',
  'stay',
  'room_occupancy',
  'block',
  'payment',
  'audit_log',
  'tenant',
] as const;

let owner: pg.Client;
const suffix = randomUUID().slice(0, 6);
const slug = `demo-${suffix}`;
const email = `demo-${suffix}@phzm.local`;
const password = 'senha-demo-segura';

async function counts(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const table of TABLES) {
    const col = table === 'tenant' ? 'id' : 'tenant_id';
    const { rows } = await owner.query<{ n: number }>(
      `select count(*)::int as n from ${table} where ${col} = (select id from organization where slug = $1)`,
      [slug],
    );
    out[table] = rows[0]!.n;
  }
  const users = await owner.query<{ n: number }>(
    'select count(*)::int as n from "user" where email = $1',
    [email],
  );
  out.user = users.rows[0]!.n;
  const members = await owner.query<{ n: number }>(
    `select count(*)::int as n from member where organization_id = (select id from organization where slug = $1)`,
    [slug],
  );
  out.member = members.rows[0]!.n;
  return out;
}

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  await deleteTenantBySlugAsOwner(owner, slug);
  const ofUser = '(select id from "user" where email = $1)';
  await owner.query(`delete from session where user_id in ${ofUser}`, [email]);
  await owner.query(`delete from account where user_id in ${ofUser}`, [email]);
  await owner.query('delete from "user" where email = $1', [email]);
  await owner.end();
});

describe('seedDemo', () => {
  it('cria o hotel demo e, na segunda execução, não duplica nada', async () => {
    const logs: string[] = [];
    const first = await seedDemo({ slug, email, password, log: (m) => logs.push(m) });
    expect(first.created).toBe(true);
    const afterFirst = await counts();
    expect(afterFirst).toMatchObject({
      tenant: 1,
      user: 1,
      member: 1,
      room_type: 2,
      room: 6,
      rate_plan: 2,
      price_rule: 4,
      holiday: 1,
      reservation: 5,
      stay: 6,
      room_occupancy: 7,
      block: 1,
    });
    expect(afterFirst.guest).toBeGreaterThanOrEqual(5);
    expect(afterFirst.payment).toBeGreaterThanOrEqual(2);
    expect(afterFirst.audit_log).toBeGreaterThan(0);

    const settings = await owner.query(
      `select public_booking_enabled, pix_key from tenant_settings
       where tenant_id = (select id from organization where slug = $1)`,
      [slug],
    );
    expect(settings.rows).toEqual([
      { public_booking_enabled: true, pix_key: 'pix@pousada-demo.local' },
    ]);

    const second = await seedDemo({ slug, email, password, log: (m) => logs.push(m) });
    expect(second.created).toBe(false);
    expect(await counts()).toEqual(afterFirst);
    expect(logs.some((m) => m.includes('já existe'))).toBe(true);
  });
});
