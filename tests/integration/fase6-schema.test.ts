import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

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

const TABLES = ['subscription', 'subscription_payment'];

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

/** Hotel com uma assinatura e, se pedido, uma cobrança PENDING com id do provedor. */
async function hotel(opts: { pending?: boolean } = {}) {
  const t = await createTenantAsOwner(owner, { slug: `f6-${randomUUID().slice(0, 8)}` });
  tenants.push(t.id);
  await owner.query(`insert into subscription (tenant_id, updated_at) values ($1, now())`, [t.id]);
  const providerId = `mp-${randomUUID()}`;
  let paymentId: string | null = null;
  if (opts.pending) {
    paymentId = randomUUID();
    await owner.query(
      `insert into subscription_payment (id, tenant_id, plan, billing_cycle, amount, method, provider_payment_id)
       values ($1, $2, 'POUSADA', 'MONTHLY', 19900, 'PIX_MP', $3)`,
      [paymentId, t.id, providerId],
    );
  }
  return { tenantId: t.id, slug: t.slug, providerId, paymentId };
}

/** O trecho de backfill da própria migração, para reexecutar sobre um hotel criado depois. */
function backfillSql(): string {
  const dir = path.join(process.cwd(), 'prisma', 'migrations');
  const name = readdirSync(dir).find((d) => d.endsWith('_fase6_assinatura'));
  if (!name) throw new Error('migração fase6_assinatura não encontrada');
  const sql = readFileSync(path.join(dir, name, 'migration.sql'), 'utf8');
  const m = /-- backfill:inicio[^\n]*\n([\s\S]*?)-- backfill:fim/.exec(sql);
  if (!m) throw new Error('marcadores do backfill não encontrados');
  return m[1]!;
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

describe('Fase 6A: assinatura, cobranças, RLS e funções da plataforma', () => {
  it('as duas tabelas têm RLS ENABLE e FORCE e a política tenant_isolation', async () => {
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
          -- Só o schema public: o pg-boss do teste do worker cria pgboss.subscription.
          and c.relnamespace = 'public'::regnamespace
        order by c.relname`,
      [TABLES],
    );
    expect(rows).toEqual(
      TABLES.map((relname) => ({
        relname,
        relrowsecurity: true,
        relforcerowsecurity: true,
        policies: 1,
      })),
    );
  });

  it('um hotel não lê a assinatura nem as cobranças de outro hotel', async () => {
    const a = await hotel({ pending: true });
    await hotel({ pending: true });
    for (const table of TABLES) {
      const { rows } = await asTenant(a.tenantId, (c) =>
        c.query<{ tenant_id: string }>(`select tenant_id from ${table}`),
      );
      expect(rows.map((r) => r.tenant_id)).toEqual([a.tenantId]);
    }
  });

  it('sem contexto de hotel o papel da aplicação não lê nada', async () => {
    await hotel({ pending: true });
    for (const table of TABLES) {
      const r = await app.query(`select 1 from ${table}`);
      expect(r.rowCount).toBe(0);
    }
  });

  it('gravar a assinatura ou a cobrança de outro hotel é recusado pela RLS (42501)', async () => {
    const a = await hotel();
    const b = await hotel();
    await expect(
      asTenant(a.tenantId, (c) =>
        c.query(
          `insert into subscription_payment (id, tenant_id, plan, billing_cycle, amount, method)
           values (gen_random_uuid(), $1, 'HOTEL', 'YEARLY', 349000, 'MANUAL')`,
          [b.tenantId],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
    const updated = await asTenant(a.tenantId, (c) =>
      c.query(`update subscription set founder_discount = true where tenant_id = $1`, [b.tenantId]),
    );
    expect(updated.rowCount).toBe(0);
  });

  it('o segundo PENDING do mesmo hotel viola a unicidade; outros status não', async () => {
    const a = await hotel({ pending: true });
    const insert = (status: string) =>
      owner.query(
        `insert into subscription_payment (id, tenant_id, plan, billing_cycle, amount, method, status)
         values (gen_random_uuid(), $1, 'POUSADA', 'MONTHLY', 19900, 'PIX_MP', $2)`,
        [a.tenantId, status],
      );
    await expect(insert('PENDING')).rejects.toMatchObject({ code: '23505' });
    await expect(insert('CANCELLED')).resolves.toBeDefined();
    await expect(insert('APPROVED')).resolves.toBeDefined();
    // Outro hotel pode ter o seu PENDING.
    await expect(hotel({ pending: true })).resolves.toBeDefined();
  });

  it('o backfill cria a assinatura de um hotel existente no menor plano que cabe', async () => {
    const t = await createTenantAsOwner(owner, { slug: `f6b-${randomUUID().slice(0, 8)}` });
    tenants.push(t.id);
    const type = await createRoomTypeAsOwner(owner, t.id);
    for (let i = 0; i < 11; i++) await createRoomAsOwner(owner, t.id, type.id);
    // Inativos não contam: com eles seriam 30 (HOTEL).
    for (let i = 0; i < 19; i++) {
      await createRoomAsOwner(owner, t.id, type.id, { active: false });
    }
    const already = await hotel();
    await owner.query(`update subscription set plan = 'HOTEL' where tenant_id = $1`, [
      already.tenantId,
    ]);

    await owner.query(backfillSql());

    const { rows } = await owner.query<{
      tenant_id: string;
      plan: string;
      billing_cycle: string;
      current_period_end: Date | null;
    }>(
      `select tenant_id, plan, billing_cycle, current_period_end from subscription
        where tenant_id = any($1) order by plan`,
      [[t.id, already.tenantId]],
    );
    expect(rows).toEqual([
      { tenant_id: t.id, plan: 'POUSADA', billing_cycle: 'MONTHLY', current_period_end: null },
      // O backfill não mexe em quem já tem assinatura.
      {
        tenant_id: already.tenantId,
        plan: 'HOTEL',
        billing_cycle: 'MONTHLY',
        current_period_end: null,
      },
    ]);
  });

  it('subscription_payment_lookup devolve só hotel e id, e nada para id desconhecido', async () => {
    const a = await hotel({ pending: true });
    const found = await app.query('select * from public.subscription_payment_lookup($1)', [
      a.providerId,
    ]);
    expect(found.rows).toEqual([{ tenant_id: a.tenantId, id: a.paymentId }]);
    const none = await app.query('select * from public.subscription_payment_lookup($1)', [
      'nao-existe',
    ]);
    expect(none.rowCount).toBe(0);
  });

  it('platform_subscription_overview lista os hotéis com quartos ativos e o PENDING', async () => {
    const a = await hotel({ pending: true });
    const type = await createRoomTypeAsOwner(owner, a.tenantId);
    await createRoomAsOwner(owner, a.tenantId, type.id);
    await createRoomAsOwner(owner, a.tenantId, type.id, { active: false });
    const { rows } = await app.query(
      'select * from public.platform_subscription_overview() where tenant_id = $1',
      [a.tenantId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      slug: a.slug,
      status: 'TRIAL',
      plan: 'POUSADA',
      founder_discount: false,
      current_period_end: null,
      active_rooms: 1,
      pending_amount: 19900,
    });
    expect(Object.keys(rows[0]).sort()).toEqual([
      'active_rooms',
      // Fase 6B: o cartão vigente.
      'card_amount',
      'card_amount_pending',
      'card_status',
      'current_period_end',
      'founder_discount',
      'name',
      'pending_amount',
      'pending_created_at',
      'plan',
      'slug',
      'status',
      'tenant_id',
      'trial_ends_at',
    ]);
  });

  it('as funções novas não são executáveis por PUBLIC', async () => {
    const { rows } = await owner.query<{ proname: string; public_exec: boolean }>(
      `select p.proname,
              has_function_privilege('public', p.oid, 'execute') as public_exec
         from pg_proc p
        where p.proname in ('subscription_payment_lookup', 'platform_subscription_overview', 'platform_subscription_overview_v2')
        order by p.proname`,
    );
    expect(rows).toEqual([
      { proname: 'platform_subscription_overview', public_exec: false },
      { proname: 'platform_subscription_overview_v2', public_exec: false },
      { proname: 'subscription_payment_lookup', public_exec: false },
    ]);
  });
});
