import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { SUBSCRIPTION_ALERT_ACTIONS } from '@/modules/billing/subscription-alerts';

import { appUrl, ownerUrl } from '../setup/db';
import { createTenantAsOwner, deleteTenantAsOwner } from '../setup/factories';

let owner: pg.Client;
let app: pg.Client;
const tenants: string[] = [];
const users: string[] = [];

const TABLES = ['billing_notification', 'card_preapproval', 'terms_acceptance'];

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
  const t = await createTenantAsOwner(owner, { slug: `f6b-${randomUUID().slice(0, 8)}` });
  tenants.push(t.id);
  await owner.query(`insert into subscription (tenant_id, updated_at) values ($1, now())`, [t.id]);
  return t.id;
}

async function user(): Promise<string> {
  const id = randomUUID();
  users.push(id);
  await owner.query(
    `insert into "user" (id, name, email, updated_at) values ($1, 'Teste', $2, now())`,
    [id, `f6b-${id.slice(0, 8)}@example.com`],
  );
  return id;
}

async function addMember(tenantId: string, userId: string, role: string, createdAt: string) {
  await owner.query(
    `insert into member (id, organization_id, user_id, role, created_at)
     values (gen_random_uuid(), $1, $2, $3, $4)`,
    [tenantId, userId, role, createdAt],
  );
}

async function preapproval(
  tenantId: string,
  status = 'AUTHORIZED',
): Promise<{ id: string; preapprovalId: string }> {
  const id = randomUUID();
  const preapprovalId = `PA-${randomUUID()}`;
  await owner.query(
    `insert into card_preapproval (id, tenant_id, preapproval_id, status, card_plan, card_cycle,
                                   card_amount, start_date)
     values ($1, $2, $3, $4, 'POUSADA', 'MONTHLY', 19900, now() + interval '10 minutes')`,
    [id, tenantId, preapprovalId, status],
  );
  return { id, preapprovalId };
}

async function notification(tenantId: string, dedupeKey = `k-${randomUUID()}`) {
  await owner.query(
    `insert into billing_notification (id, tenant_id, kind, dedupe_key)
     values (gen_random_uuid(), $1, 'DUE_SOON', $2)`,
    [tenantId, dedupeKey],
  );
  return dedupeKey;
}

async function acceptance(tenantId: string, userId = 'u-1') {
  await owner.query(
    `insert into terms_acceptance (id, tenant_id, user_id, version, source)
     values (gen_random_uuid(), $1, $2, '2026-12-01', 'SIGNUP')`,
    [tenantId, userId],
  );
}

/** Uma linha em cada tabela nova do hotel. */
async function fill(tenantId: string) {
  await preapproval(tenantId);
  await notification(tenantId);
  await acceptance(tenantId);
}

/** O trecho de backfill da própria migração, para reexecutar sobre hotéis criados depois. */
function backfillSql(): string {
  const dir = path.join(process.cwd(), 'prisma', 'migrations');
  const name = readdirSync(dir).find((d) => d.endsWith('_fase6b_cartao_emails_termos'));
  if (!name) throw new Error('migração fase6b_cartao_emails_termos não encontrada');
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
  if (users.length) await owner.query(`delete from "user" where id = any($1)`, [users]);
  await owner.end();
  await app.end();
});

describe('Fase 6B: cartão, outbox de e-mail, aceites dos termos, RLS e funções', () => {
  it('as três tabelas têm RLS ENABLE e FORCE e a política tenant_isolation', async () => {
    const { rows } = await owner.query(
      `select c.relname, c.relrowsecurity, c.relforcerowsecurity,
              (select count(*)::int from pg_policies p
                where p.tablename = c.relname and p.policyname = 'tenant_isolation') as policies
         from pg_class c
        where c.relname = any($1) and c.relkind = 'r'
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

  it('as políticas do dono existem e a temporária do backfill foi removida', async () => {
    // O owner dos testes é superusuário e ignora RLS: só a estrutura pega a falta das políticas.
    const { rows } = await owner.query<{ tablename: string; policyname: string; cmd: string }>(
      `select tablename, policyname, cmd from pg_policies
        where schemaname = 'public'
          and policyname in ('owner_card_preapproval_lookup', 'owner_billing_notification_select',
                             'owner_billing_notification_update', 'owner_backfill_audit')
        order by policyname`,
    );
    expect(rows).toEqual([
      {
        tablename: 'billing_notification',
        policyname: 'owner_billing_notification_select',
        cmd: 'SELECT',
      },
      {
        tablename: 'billing_notification',
        policyname: 'owner_billing_notification_update',
        cmd: 'UPDATE',
      },
      { tablename: 'card_preapproval', policyname: 'owner_card_preapproval_lookup', cmd: 'SELECT' },
    ]);
  });

  it('um hotel não lê as linhas de outro, e sem contexto não lê nada', async () => {
    const a = await hotel();
    const b = await hotel();
    await fill(a);
    await fill(b);
    for (const table of TABLES) {
      const { rows } = await asTenant(a, (c) =>
        c.query<{ tenant_id: string }>(`select tenant_id from ${table}`),
      );
      expect(rows.map((r) => r.tenant_id)).toEqual([a]);
      const none = await app.query(`select 1 from ${table}`);
      expect(none.rowCount).toBe(0);
    }
  });

  it('gravar linha com o tenant_id de outro hotel é recusado pela RLS (42501)', async () => {
    const a = await hotel();
    const b = await hotel();
    const inserts = [
      `insert into card_preapproval (id, tenant_id, preapproval_id, status, card_plan, card_cycle,
                                     card_amount, start_date)
       values (gen_random_uuid(), $1, 'PA-${randomUUID()}', 'PENDING', 'POUSADA', 'MONTHLY', 19900, now())`,
      `insert into billing_notification (id, tenant_id, kind, dedupe_key)
       values (gen_random_uuid(), $1, 'PAST_DUE', 'x')`,
      `insert into terms_acceptance (id, tenant_id, user_id, version, source)
       values (gen_random_uuid(), $1, 'u', 'v', 'REACCEPT')`,
    ];
    for (const sql of inserts) {
      await expect(asTenant(a, (c) => c.query(sql, [b]))).rejects.toMatchObject({
        code: '42501',
      });
    }
  });

  it('terms_acceptance é só inserção para phzm_app e phzm_web', async () => {
    const a = await hotel();
    await acceptance(a);
    for (const role of ['phzm_web', 'phzm_app']) {
      for (const sql of [
        `update terms_acceptance set version = 'x'`,
        `delete from terms_acceptance`,
      ]) {
        await expect(
          asTenant(a, async (c) => {
            if (role === 'phzm_app') await c.query('set local role phzm_app');
            return c.query(sql);
          }),
        ).rejects.toMatchObject({ code: '42501' });
      }
    }
    // Inserir continua liberado no próprio hotel.
    await expect(
      asTenant(a, (c) =>
        c.query(
          `insert into terms_acceptance (id, tenant_id, user_id, version, source)
           values (gen_random_uuid(), $1, 'u', 'v2', 'REACCEPT')`,
          [a],
        ),
      ),
    ).resolves.toBeDefined();
  });

  it('a mesma dedupe_key no mesmo hotel viola a unicidade; em outro hotel entra', async () => {
    const a = await hotel();
    const b = await hotel();
    const key = await notification(a);
    await expect(notification(a, key)).rejects.toMatchObject({ code: '23505' });
    await expect(notification(b, key)).resolves.toBe(key);
  });

  it('subscription_preapproval_lookup devolve o hotel e nada para id desconhecido', async () => {
    const a = await hotel();
    const p = await preapproval(a, 'CANCELLED');
    const found = await app.query('select * from public.subscription_preapproval_lookup($1)', [
      p.preapprovalId,
    ]);
    expect(found.rows).toEqual([{ tenant_id: a }]);
    const none = await app.query('select * from public.subscription_preapproval_lookup($1)', [
      'PA-nao-existe',
    ]);
    expect(none.rowCount).toBe(0);
  });

  it('platform_subscription_overview traz o cartão vigente e nulo sem cartão', async () => {
    const withCard = await hotel();
    const without = await hotel();
    const p = await preapproval(withCard, 'AUTHORIZED');
    await owner.query(`update card_preapproval set card_amount_pending = 34900 where id = $1`, [
      p.id,
    ]);
    await owner.query(`update subscription set card_preapproval_id = $1 where tenant_id = $2`, [
      p.id,
      withCard,
    ]);
    // Um preapproval antigo, não vigente, não aparece.
    await preapproval(without, 'CANCELLED');
    // A v1 e a v2 (a que o admin lê, com os alertas) trazem as mesmas colunas do cartão.
    for (const fn of ['platform_subscription_overview', 'platform_subscription_overview_v2']) {
      const { rows } = await app.query(
        `select tenant_id, card_status, card_amount, card_amount_pending
           from public.${fn}() where tenant_id = any($1)`,
        [[withCard, without]],
      );
      const byId = Object.fromEntries(rows.map((r) => [r.tenant_id, r]));
      expect(byId[withCard]).toEqual({
        tenant_id: withCard,
        card_status: 'AUTHORIZED',
        card_amount: 19900,
        card_amount_pending: 34900,
      });
      expect(byId[without]).toEqual({
        tenant_id: without,
        card_status: null,
        card_amount: null,
        card_amount_pending: null,
      });
    }
  });

  it('platform_subscription_overview_v2 mantém as colunas da 6A (alertas e fuso) e soma o cartão', async () => {
    const t = await hotel();
    const { rows } = await app.query(
      'select * from public.platform_subscription_overview_v2() where tenant_id = $1',
      [t],
    );
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0])).toEqual([
      'tenant_id',
      'slug',
      'name',
      'timezone',
      'status',
      'trial_ends_at',
      'current_period_end',
      'plan',
      'founder_discount',
      'active_rooms',
      'pending_amount',
      'pending_created_at',
      'alert_count',
      'last_alert_action',
      'last_alert_at',
      'card_status',
      'card_amount',
      'card_amount_pending',
    ]);
    expect(rows[0]).toMatchObject({ alert_count: 0, last_alert_action: null, card_status: null });
  });

  it('a v2 conta cada alerta de cobrança da lista do admin, inclusive os do cartão', async () => {
    const t = await hotel();
    const base = Date.now() - 60 * 60 * 1000;
    const insert = (action: string, metadata: object, at: Date) =>
      owner.query(
        `insert into audit_log (id, tenant_id, action, entity, metadata, created_at)
         values (gen_random_uuid(), $1, $2, 'subscription_payment', $3::jsonb, $4)`,
        [t, action, JSON.stringify(metadata), at],
      );
    const overview = async () => {
      const { rows } = await app.query(
        `select alert_count, last_alert_action
           from public.platform_subscription_overview_v2() where tenant_id = $1`,
        [t],
      );
      return rows[0];
    };

    // Os dois que motivaram a correção, explícitos: o do `card_start_stale` também conta.
    await insert(
      'subscription.double_charge_possible',
      { alert: true, reason: 'card_start_stale' },
      new Date(base),
    );
    expect(await overview()).toEqual({
      alert_count: 1,
      last_alert_action: 'subscription.double_charge_possible',
    });
    await insert('subscription.card_amount_mismatch', { alert: true }, new Date(base + 1000));
    expect(await overview()).toEqual({
      alert_count: 2,
      last_alert_action: 'subscription.card_amount_mismatch',
    });

    // Cada ação da lista do admin entra na contagem e vira o último alerta.
    let count = 2;
    for (const [i, action] of SUBSCRIPTION_ALERT_ACTIONS.entries()) {
      await insert(action, { alert: true }, new Date(base + (i + 2) * 1000));
      count += 1;
      expect(await overview()).toEqual({ alert_count: count, last_alert_action: action });
    }

    // Sem `metadata.alert`, não conta.
    await insert('subscription.card_amount_pending', { alert: false }, new Date(base + 60_000));
    expect(await overview()).toEqual({
      alert_count: count,
      last_alert_action: SUBSCRIPTION_ALERT_ACTIONS.at(-1),
    });
  });

  it('a policy owner_subscription_alerts e a v2 têm a mesma lista de ações do admin', async () => {
    const { rows: policies } = await owner.query(
      `select qual from pg_policies
        where schemaname = 'public' and tablename = 'audit_log'
          and policyname = 'owner_subscription_alerts'`,
    );
    expect(policies).toHaveLength(1);
    const {
      rows: [fn],
    } = await owner.query(
      `select pg_get_functiondef('public.platform_subscription_overview_v2()'::regprocedure) def`,
    );
    const quoted = (text: string) =>
      [...text.matchAll(/'(subscription\.[a-z_]+)'/g)].map((m) => m[1]).sort();
    const expected = [...SUBSCRIPTION_ALERT_ACTIONS].sort();
    expect(quoted(policies[0].qual)).toEqual(expected);
    expect(quoted(fn.def)).toEqual(expected);
  });

  it('as funções não são executáveis por PUBLIC', async () => {
    const { rows } = await owner.query(
      `select p.proname, has_function_privilege('public', p.oid, 'execute') as public_exec
         from pg_proc p
        where p.proname in ('subscription_preapproval_lookup', 'platform_subscription_overview',
                            'platform_subscription_overview_v2')
        order by p.proname`,
    );
    expect(rows).toEqual([
      { proname: 'platform_subscription_overview', public_exec: false },
      { proname: 'platform_subscription_overview_v2', public_exec: false },
      { proname: 'subscription_preapproval_lookup', public_exec: false },
    ]);
  });

  it('o backfill grava SIGNUP com o ator da auditoria, senão o Dono mais antigo', async () => {
    const auditActor = await user();
    const oldestOwner = await user();
    const newerOwner = await user();

    // Hotel com auditoria: vale o ator, mesmo havendo Dono mais antigo.
    const withAudit = await hotel();
    await addMember(withAudit, oldestOwner, 'owner', '2026-01-01');
    await owner.query(
      `insert into audit_log (id, tenant_id, actor_user_id, action, entity, created_at)
       values (gen_random_uuid(), $1, $2, 'tenant.terms_accepted', 'tenant', '2026-02-01')`,
      [withAudit, auditActor],
    );
    await owner.query(
      `update subscription set terms_version = '2026-12-01', terms_accepted_at = '2026-02-01'
        where tenant_id = $1`,
      [withAudit],
    );

    // Hotel sem auditoria: o Dono mais antigo (o Gerente mais antigo não conta).
    const ownerOnly = await hotel();
    await addMember(ownerOnly, auditActor, 'manager', '2025-01-01');
    await addMember(ownerOnly, newerOwner, 'owner', '2026-03-01');
    await addMember(ownerOnly, oldestOwner, 'owner', '2026-01-01');
    await owner.query(`update subscription set terms_version = '2026-12-01' where tenant_id = $1`, [
      ownerOnly,
    ]);

    // Hotel sem ninguém e hotel sem termos aceitos: nenhuma linha.
    const nobody = await hotel();
    await owner.query(`update subscription set terms_version = '2026-12-01' where tenant_id = $1`, [
      nobody,
    ]);
    const noTerms = await hotel();
    await addMember(noTerms, oldestOwner, 'owner', '2026-01-01');

    await owner.query(backfillSql());
    // Idempotente: rodar de novo não duplica.
    await owner.query(backfillSql());

    const { rows } = await owner.query<{
      tenant_id: string;
      user_id: string;
      version: string;
      source: string;
      accepted_at: Date;
    }>(
      `select tenant_id, user_id, version, source, accepted_at from terms_acceptance
        where tenant_id = any($1)`,
      [[withAudit, ownerOnly, nobody, noTerms]],
    );
    const byId = Object.fromEntries(rows.map((r) => [r.tenant_id, r]));
    expect(rows).toHaveLength(2);
    expect(byId[withAudit]).toMatchObject({
      user_id: auditActor,
      version: '2026-12-01',
      source: 'SIGNUP',
      accepted_at: new Date('2026-02-01T00:00:00Z'),
    });
    expect(byId[ownerOnly]).toMatchObject({
      user_id: oldestOwner,
      version: '2026-12-01',
      source: 'SIGNUP',
    });
    // Sem terms_accepted_at, vale a hora do backfill.
    expect(byId[ownerOnly]!.accepted_at.getTime()).toBeGreaterThan(Date.now() - 60_000);
  });

  it('deleteTenantAsOwner apaga um hotel com linha em cada tabela nova', async () => {
    const t = await createTenantAsOwner(owner, { slug: `f6b-del-${randomUUID().slice(0, 8)}` });
    await owner.query(`insert into subscription (tenant_id, updated_at) values ($1, now())`, [
      t.id,
    ]);
    const p = await preapproval(t.id);
    await owner.query(`update subscription set card_preapproval_id = $1 where tenant_id = $2`, [
      p.id,
      t.id,
    ]);
    await notification(t.id);
    await acceptance(t.id);
    await expect(deleteTenantAsOwner(owner, t.id)).resolves.toBeUndefined();
    const left = await owner.query('select 1 from tenant where id = $1', [t.id]);
    expect(left.rowCount).toBe(0);
  });
});
