/**
 * Fase 6B, Tarefa 7: as notificações de cobrança gravadas na outbox pelos eventos (mudança de
 * status no tick e no `extendTrial`, e o passo `DUE_SOON` do tick). O envio é da Tarefa 8.
 */
import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { extendTrial } from '@/modules/billing/platform-admin';
import { getAuth } from '@/server/auth/auth';
import { db } from '@/server/db/client';
import type { OwnerQuery } from '@/server/db/owner';
import { runBillingTick } from '@/worker/jobs/billing-tick';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createTenantAsOwner, deleteTenantAsOwner } from '../setup/factories';

const PASSWORD = 'senha-super-segura';
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const TAG = randomUUID().slice(0, 8);
const ADMIN_EMAIL = `admin-notif-${TAG}@example.com`;
const ORIGINAL_ADMINS = process.env.PLATFORM_ADMIN_USER_IDS;

/** Fim do teste: 10/01/2034 ao meio-dia de São Paulo. */
const TRIAL_END = new Date('2034-01-10T15:00:00.000Z');
const at = (iso: string) => new Date(`${iso}T15:00:00.000Z`);

let owner: pg.Client;
let adminHeaders: Headers;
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

async function tenant(trialEndsAt = TRIAL_END, status = 'TRIAL'): Promise<string> {
  const { id } = await createTenantAsOwner(owner);
  tenants.push(id);
  await owner.query(
    `update tenant set trial_ends_at = $2, status = $3::tenant_status where id = $1`,
    [id, trialEndsAt, status],
  );
  return id;
}

/** Preapproval vigente `AUTHORIZED`, inserido pela owner (o cartão é da Tarefa 14). */
async function authorizedCard(tenantId: string): Promise<void> {
  const { rows } = await owner.query<{ id: string }>(
    `insert into card_preapproval (id, tenant_id, preapproval_id, status, card_plan, card_cycle,
                                   card_amount, start_date, authorized_at)
     values (gen_random_uuid(), $1, $2, 'AUTHORIZED', 'POUSADA', 'MONTHLY', 19900, now(), now())
     returning id`,
    [tenantId, `PA-${randomUUID()}`],
  );
  await owner.query(
    `insert into subscription (tenant_id, plan, billing_cycle, card_preapproval_id, updated_at)
     values ($1, 'POUSADA', 'MONTHLY', $2, now())
     on conflict (tenant_id) do update set card_preapproval_id = excluded.card_preapproval_id`,
    [tenantId, rows[0]!.id],
  );
}

async function notificationsOf(tenantId: string) {
  const { rows } = await owner.query<{
    kind: string;
    dedupe_key: string;
    status: string;
    data: Record<string, unknown>;
    next_attempt_at: Date;
  }>(
    `select kind::text, dedupe_key, status::text, data, next_attempt_at
       from billing_notification where tenant_id = $1 order by dedupe_key`,
    [tenantId],
  );
  return rows;
}

const iso = TRIAL_END.toISOString();

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
  const res = await getAuth().api.signUpEmail({
    body: { name: 'Admin da plataforma', email: ADMIN_EMAIL, password: PASSWORD },
  });
  adminHeaders = await signInHeaders(ADMIN_EMAIL, PASSWORD);
  process.env.PLATFORM_ADMIN_USER_IDS = res.user.id;
});

afterAll(async () => {
  process.env.PLATFORM_ADMIN_USER_IDS = ORIGINAL_ADMINS;
  for (const id of tenants) await deleteTenantAsOwner(owner, id);
  await owner.query(`delete from "user" where email = $1`, [ADMIN_EMAIL]);
  await owner.end();
  await db.$disconnect();
});

describe('mudança de status no billing.tick', () => {
  it('TRIAL vencido há 1 dia → PAST_DUE e uma notificação; rodar de novo não grava outra', async () => {
    const id = await tenant();
    await expect(runBillingTick({ now: () => at('2034-01-11') }, only(id))).resolves.toEqual({
      changed: 1,
      expired: 0,
      dueSoon: 0,
      termsNotices: 0,
    });
    const rows = await notificationsOf(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: 'PAST_DUE',
      dedupe_key: `status:PAST_DUE:${iso}`,
      status: 'PENDING',
      data: { paidUntil: iso },
    });

    await runBillingTick({ now: () => at('2034-01-11') }, only(id));
    expect(await notificationsOf(id)).toHaveLength(1);

    // Dia 8 de atraso: RESTRICTED ganha a sua.
    await runBillingTick({ now: () => at('2034-01-17') }, only(id));
    expect((await notificationsOf(id)).map((r) => r.dedupe_key)).toEqual([
      `status:PAST_DUE:${iso}`,
      `status:RESTRICTED:${iso}`,
    ]);
  });

  it('com o cartão AUTHORIZED, o PAST_DUE espera até paidUntil + 48 h', async () => {
    const id = await tenant();
    await authorizedCard(id);
    await runBillingTick({ now: () => at('2034-01-11') }, only(id));
    const rows = await notificationsOf(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.kind).toBe('PAST_DUE');
    expect(rows[0]!.next_attempt_at.getTime()).toBe(TRIAL_END.getTime() + 48 * HOUR);
  });
});

describe('extendTrial', () => {
  const NOW = new Date('2034-05-10T15:00:00.000Z');

  it('de RESTRICTED para TRIAL não grava notificação', async () => {
    const id = await tenant(new Date(NOW.getTime() - 20 * DAY), 'RESTRICTED');
    const result = await extendTrial(adminHeaders, { tenantId: id, days: 30 }, { now: () => NOW });
    expect(result.status).toBe('TRIAL');
    expect(await notificationsOf(id)).toEqual([]);
  });

  it('um extendTrial curto que deixa PAST_DUE grava a notificação com o novo vencimento', async () => {
    const trialEnd = new Date(NOW.getTime() - 20 * DAY);
    const id = await tenant(trialEnd, 'RESTRICTED');
    const result = await extendTrial(adminHeaders, { tenantId: id, days: 15 }, { now: () => NOW });
    expect(result.status).toBe('PAST_DUE');
    const paidUntil = new Date(trialEnd.getTime() + 15 * DAY).toISOString();
    const rows = await notificationsOf(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: 'PAST_DUE',
      dedupe_key: `status:PAST_DUE:${paidUntil}`,
      status: 'PENDING',
      data: { paidUntil },
    });
    const { rows: audits } = await owner.query<{ actor_user_id: string | null }>(
      `select actor_user_id from audit_log
        where tenant_id = $1 and action = 'subscription.status_changed'`,
      [id],
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]!.actor_user_id).not.toBeNull();
  });
});

describe('DUE_SOON no billing.tick', () => {
  it('primeira avaliação com 1 dia: PENDING no 1, SKIPPED no 3 e no 7', async () => {
    const id = await tenant();
    await expect(runBillingTick({ now: () => at('2034-01-09') }, only(id))).resolves.toEqual({
      changed: 0,
      expired: 0,
      dueSoon: 1,
      termsNotices: 0,
    });
    const rows = await notificationsOf(id);
    expect(rows.map((r) => [r.dedupe_key, r.status, r.kind])).toEqual([
      [`due:${iso}:1`, 'PENDING', 'DUE_SOON'],
      [`due:${iso}:3`, 'SKIPPED', 'DUE_SOON'],
      [`due:${iso}:7`, 'SKIPPED', 'DUE_SOON'],
    ]);
    expect(rows[0]!.data).toEqual({ paidUntil: iso, days: 1 });

    // Mesmo dia de novo: nada novo.
    await expect(runBillingTick({ now: () => at('2034-01-09') }, only(id))).resolves.toEqual({
      changed: 0,
      expired: 0,
      dueSoon: 0,
      termsNotices: 0,
    });
    // Com a chave 1 já gravada, uma avaliação com 2 dias (limiar 3) não grava nada.
    await runBillingTick({ now: () => at('2034-01-08') }, only(id));
    expect(await notificationsOf(id)).toHaveLength(3);
  });

  it('avaliado com 7 e depois com 3: PENDING nos dois', async () => {
    const id = await tenant();
    await runBillingTick({ now: () => at('2034-01-03') }, only(id));
    expect((await notificationsOf(id)).map((r) => [r.dedupe_key, r.status])).toEqual([
      [`due:${iso}:7`, 'PENDING'],
    ]);
    await runBillingTick({ now: () => at('2034-01-07') }, only(id));
    expect((await notificationsOf(id)).map((r) => [r.dedupe_key, r.status])).toEqual([
      [`due:${iso}:3`, 'PENDING'],
      [`due:${iso}:7`, 'PENDING'],
    ]);
    // 2 dias: o limiar 3 já está gravado.
    await runBillingTick({ now: () => at('2034-01-08') }, only(id));
    expect(await notificationsOf(id)).toHaveLength(2);
  });

  it('período pago perto do fim também avisa; longe do fim, não', async () => {
    const near = await tenant(at('2033-12-01'), 'ACTIVE');
    const far = await tenant(at('2033-12-01'), 'ACTIVE');
    for (const [id, end] of [
      [near, at('2034-01-10')],
      [far, at('2034-02-10')],
    ] as const) {
      await owner.query(
        `insert into subscription (tenant_id, plan, billing_cycle, current_period_end, updated_at)
         values ($1, 'POUSADA', 'MONTHLY', $2, now())`,
        [id, end],
      );
    }
    await runBillingTick({ now: () => at('2034-01-07') }, only(near, far));
    expect((await notificationsOf(near)).map((r) => r.dedupe_key)).toContain(`due:${iso}:3`);
    expect(await notificationsOf(far)).toEqual([]);
  });

  it('hotel com o cartão AUTHORIZED não recebe DUE_SOON', async () => {
    const id = await tenant();
    await authorizedCard(id);
    await runBillingTick({ now: () => at('2034-01-09') }, only(id));
    expect(await notificationsOf(id)).toEqual([]);
  });
});
