import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db } from '@/server/db/client';
import type { OwnerQuery } from '@/server/db/owner';
import { runBillingTick } from '@/worker/jobs/billing-tick';

import { ownerUrl } from '../setup/db';
import { createTenantAsOwner, deleteTenantAsOwner } from '../setup/factories';

/** Fim do teste: 10/01/2034 ao meio-dia de São Paulo (o dia 1 de atraso é o próprio 10/01). */
const TRIAL_END = new Date('2034-01-10T15:00:00.000Z');
const at = (iso: string) => new Date(`${iso}T15:00:00.000Z`);

let owner: pg.Client;
const tenants: string[] = [];

/** Só os hotéis deste arquivo: os outros arquivos rodam no mesmo banco. */
function only(...tenantIds: string[]): OwnerQuery {
  return {
    async query<R extends Record<string, unknown>>(text: string, values: unknown[] = []) {
      const { rows } = await owner.query(
        `select * from (${text}) q where q.tenant_id = any($${values.length + 1}::text[])`,
        [...values, tenantIds],
      );
      return { rows: rows as R[] };
    },
  };
}

async function tenant(trialEndsAt = TRIAL_END): Promise<string> {
  const { id } = await createTenantAsOwner(owner);
  tenants.push(id);
  await owner.query(`update tenant set trial_ends_at = $2 where id = $1`, [id, trialEndsAt]);
  return id;
}

async function statusOf(id: string): Promise<string> {
  const { rows } = await owner.query<{ status: string }>(
    'select status::text from tenant where id = $1',
    [id],
  );
  return rows[0]!.status;
}

async function statusAudits(id: string) {
  const { rows } = await owner.query<{ metadata: Record<string, unknown>; actor: string | null }>(
    `select metadata, actor_user_id as actor from audit_log
      where tenant_id = $1 and action = 'subscription.status_changed' order by created_at, id`,
    [id],
  );
  return rows;
}

async function pendingPayment(tenantId: string, expiresAt: Date): Promise<string> {
  const { rows } = await owner.query<{ id: string }>(
    `insert into subscription_payment (id, tenant_id, plan, billing_cycle, amount, method, status,
                                       expires_at)
     values (gen_random_uuid(), $1, 'POUSADA', 'MONTHLY', 19900, 'PIX_MP', 'PENDING', $2)
     returning id`,
    [tenantId, expiresAt],
  );
  return rows[0]!.id;
}

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  for (const id of tenants) await deleteTenantAsOwner(owner, id);
  await owner.end();
  await db.$disconnect();
});

describe('runBillingTick', () => {
  it('TRIAL vencido: PAST_DUE no dia seguinte, RESTRICTED no dia 8 e SUSPENDED no dia 60', async () => {
    const id = await tenant();
    const scoped = only(id);
    expect(await statusOf(id)).toBe('TRIAL');

    // Vencido há 1 dia.
    await expect(runBillingTick({ now: () => at('2034-01-11') }, scoped)).resolves.toEqual({
      changed: 1,
      expired: 0,
      dueSoon: 0,
      termsNotices: 0,
    });
    expect(await statusOf(id)).toBe('PAST_DUE');

    // Rodar de novo no mesmo dia não muda nada.
    await expect(runBillingTick({ now: () => at('2034-01-11') }, scoped)).resolves.toEqual({
      changed: 0,
      expired: 0,
      dueSoon: 0,
      termsNotices: 0,
    });

    await runBillingTick({ now: () => at('2034-01-16') }, scoped);
    expect(await statusOf(id)).toBe('PAST_DUE');
    await runBillingTick({ now: () => at('2034-01-17') }, scoped);
    expect(await statusOf(id)).toBe('RESTRICTED');

    await runBillingTick({ now: () => at('2034-03-09') }, scoped);
    expect(await statusOf(id)).toBe('RESTRICTED');
    await runBillingTick({ now: () => at('2034-03-10') }, scoped);
    expect(await statusOf(id)).toBe('SUSPENDED');

    const audits = await statusAudits(id);
    expect(audits.map((a) => a.metadata)).toEqual([
      { from: 'TRIAL', to: 'PAST_DUE' },
      { from: 'PAST_DUE', to: 'RESTRICTED' },
      { from: 'RESTRICTED', to: 'SUSPENDED' },
    ]);
    expect(audits.every((a) => a.actor === null)).toBe(true);
  });

  it('a virada de status acompanha a meia-noite local em UTC-4 e UTC-5', async () => {
    const a = await tenant();
    const b = await tenant();
    await owner.query(`update tenant set timezone = 'America/Manaus' where id = $1`, [a]);
    await owner.query(`update tenant set timezone = 'America/Rio_Branco' where id = $1`, [b]);
    const scoped = only(a, b);
    const tick = (hour: string) =>
      runBillingTick({ now: () => new Date(`2034-01-17T${hour}:15:00Z`) }, scoped);
    await tick('03');
    expect(await statusOf(a)).toBe('PAST_DUE');
    expect(await statusOf(b)).toBe('PAST_DUE');
    expect(await tick('04')).toEqual({ changed: 1, expired: 0, dueSoon: 0, termsNotices: 0 });
    expect(await statusOf(a)).toBe('RESTRICTED');
    expect(await statusOf(b)).toBe('PAST_DUE');
    expect(await tick('05')).toEqual({ changed: 1, expired: 0, dueSoon: 0, termsNotices: 0 });
    expect(await statusOf(b)).toBe('RESTRICTED');
    expect(await tick('06')).toEqual({ changed: 0, expired: 0, dueSoon: 0, termsNotices: 0 });
  });

  it('recalcula das datas: período pago em vigor volta a ACTIVE (D8)', async () => {
    const id = await tenant();
    await owner.query(`update tenant set status = 'SUSPENDED' where id = $1`, [id]);
    await owner.query(
      `insert into subscription (tenant_id, plan, billing_cycle, current_period_end, updated_at)
       values ($1, 'HOTEL', 'MONTHLY', $2, now())`,
      [id, at('2034-04-10')],
    );
    await runBillingTick({ now: () => at('2034-03-20') }, only(id));
    expect(await statusOf(id)).toBe('ACTIVE');
    expect((await statusAudits(id)).map((a) => a.metadata)).toEqual([
      { from: 'SUSPENDED', to: 'ACTIVE' },
    ]);
  });

  it('expira a PENDING vencida há mais de 24 h; dentro da janela da varredura ela fica', async () => {
    // Teste em vigor: o status não muda, só as cobranças.
    const a = await tenant(at('2034-02-01'));
    const b = await tenant(at('2034-02-01'));
    const now = at('2034-01-20');
    const HOUR = 60 * 60_000;
    const stale = await pendingPayment(a, new Date(now.getTime() - 25 * HOUR));
    // Vencida há 1 h: a varredura ainda reconsulta o MP, então continua PENDING.
    const valid = await pendingPayment(b, new Date(now.getTime() - HOUR));

    await expect(runBillingTick({ now: () => now }, only(a, b))).resolves.toEqual({
      changed: 0,
      expired: 1,
      dueSoon: 0,
      termsNotices: 0,
    });
    const { rows } = await owner.query<{ id: string; status: string }>(
      `select id, status::text from subscription_payment where id = any($1::uuid[])`,
      [[stale, valid]],
    );
    expect(Object.fromEntries(rows.map((r) => [r.id, r.status]))).toEqual({
      [stale]: 'EXPIRED',
      [valid]: 'PENDING',
    });
    const audit = await owner.query<{ metadata: Record<string, unknown> }>(
      `select metadata from audit_log where tenant_id = $1 and action = 'subscription.pix_expired'`,
      [a],
    );
    expect(audit.rows).toEqual([{ metadata: { source: 'billing.tick' } }]);

    // De novo: nada a expirar.
    await expect(runBillingTick({ now: () => now }, only(a, b))).resolves.toEqual({
      changed: 0,
      expired: 0,
      dueSoon: 0,
      termsNotices: 0,
    });
  });
});
