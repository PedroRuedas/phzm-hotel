import { randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

process.env.PAYMENTS_ENCRYPTION_KEY = randomBytes(32).toString('base64');

import type { PlatformMp } from '@/modules/billing/platform-mp';
import { createSubscriptionCharge, saveBillingDocument } from '@/modules/billing/subscription';
import {
  addCalendarMonths,
  approveSubscriptionPayment,
  creditSubscriptionPeriod,
  syncSubscriptionPayment,
} from '@/modules/billing/subscription-sync';
import type { CreatePixInput, MpPayment } from '@/modules/payments/mp/client';
import { FakeMp } from '@/modules/payments/mp/fake-client';
import { getProcessFakeMp } from '@/modules/payments/mp/get-client';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { db } from '@/server/db/client';
import { withTenant } from '@/server/db/tenant';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';

const PASSWORD = 'senha-super-segura';
const NOW = new Date('2034-03-10T15:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const TRIAL_END = new Date(NOW.getTime() + 20 * DAY);

let owner: pg.Client;
let mp: FakeMp;
let platform: PlatformMp;

async function hotel(tag: string) {
  const suffix = `subap-${tag}-${randomUUID().slice(0, 6)}`;
  const email = `${suffix}@example.com`;
  const slug = `hotel-${suffix}`;
  const reg = await registerHotel({
    acceptTerms: true,
    ownerName: 'Maria Souza',
    email,
    password: PASSWORD,
    hotelName: `Hotel ${suffix}`,
    slug,
  });
  await owner.query(`update tenant set trial_ends_at = $2 where id = $1`, [
    reg.tenantId,
    TRIAL_END,
  ]);
  const headers = await signInHeaders(email, PASSWORD);
  await saveBillingDocument(headers, slug, { document: '529.982.247-25' });
  return { tenantId: reg.tenantId, slug, headers };
}

const deps = () => ({ now: () => NOW, platform });

async function rowsOf(tenantId: string) {
  const { rows } = await owner.query<{
    id: string;
    status: string;
    provider_payment_id: string | null;
    qr_code: string | null;
  }>(
    `select id, status::text, provider_payment_id, qr_code
       from subscription_payment where tenant_id = $1 order by created_at, id`,
    [tenantId],
  );
  return rows;
}

async function subscriptionOf(tenantId: string) {
  const { rows } = await owner.query<{
    plan: string;
    billing_cycle: string;
    current_period_end: Date | null;
    status: string;
  }>(
    `select s.plan::text, s.billing_cycle::text, s.current_period_end, t.status::text
       from subscription s join tenant t on t.id = s.tenant_id where s.tenant_id = $1`,
    [tenantId],
  );
  return rows[0]!;
}

/** Cobrança POUSADA mensal trocada por HOTEL anual: a primeira fica CANCELLED. */
async function twoCharges(tag: string) {
  const h = await hotel(tag);
  const old = await createSubscriptionCharge(
    h.headers,
    h.slug,
    { plan: 'POUSADA', billingCycle: 'MONTHLY' },
    deps(),
  );
  const fresh = await createSubscriptionCharge(
    h.headers,
    h.slug,
    { plan: 'HOTEL', billingCycle: 'YEARLY' },
    deps(),
  );
  // A ordenação das cobranças deve ser estrita, independentemente da resolução do relógio.
  await owner.query(`update subscription_payment set created_at = $2 where id = $1`, [
    old.id,
    new Date(NOW.getTime() - 1000),
  ]);
  await owner.query(`update subscription_payment set created_at = $2 where id = $1`, [
    fresh.id,
    NOW,
  ]);
  const rows = await rowsOf(h.tenantId);
  return {
    ...h,
    oldId: old.id,
    freshId: fresh.id,
    oldMp: rows[0]!.provider_payment_id!,
    freshMp: rows[1]!.provider_payment_id!,
  };
}

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

beforeEach(() => {
  mp = new FakeMp({ idBase: 5_000_000_000 + Math.floor(Math.random() * 1_000_000_000) });
  platform = { client: mp, accessToken: 'AT-PLATAFORMA' };
});

afterAll(async () => {
  await owner.end();
  await db.$disconnect();
});

describe('aprovação de cobrança cancelada e concorrência', () => {
  it('Pix antigo (CANCELLED) pago depois do novo: credita os dias, mantém o plano e alerta', async () => {
    const h = await twoCharges('late');
    mp.approve(h.freshMp);
    expect(await syncSubscriptionPayment(h.tenantId, h.freshId, deps())).toBe('APPROVED');
    const afterFresh = await subscriptionOf(h.tenantId);
    expect(afterFresh).toMatchObject({ plan: 'HOTEL', billing_cycle: 'YEARLY' });

    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      mp.approve(h.oldMp);
      expect(await syncSubscriptionPayment(h.tenantId, h.oldId, deps())).toBe('APPROVED');
      expect(errors.mock.calls.flat().join(' ')).toContain('subscription.late_payment');
    } finally {
      errors.mockRestore();
    }

    const after = await subscriptionOf(h.tenantId);
    expect(after).toMatchObject({ plan: 'HOTEL', billing_cycle: 'YEARLY', status: 'ACTIVE' });
    // O mês pago tarde soma ao ano já creditado.
    expect(after.current_period_end!.getTime()).toBe(
      addCalendarMonths(afterFresh.current_period_end!, 1).getTime(),
    );
    const { rows } = await owner.query<{ entity_id: string; metadata: Record<string, unknown> }>(
      `select entity_id, metadata from audit_log
        where tenant_id = $1 and action = 'subscription.late_payment'`,
      [h.tenantId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.entity_id).toBe(h.oldId);
    expect(rows[0]!.metadata).toMatchObject({ alert: true, previousStatus: 'CANCELLED' });
    expect(JSON.stringify(rows[0]!.metadata)).not.toContain('52998224725');
  });

  it('Pix antigo pago antes do novo: não troca o plano pelo antigo', async () => {
    const h = await twoCharges('late-first');
    await owner.query(
      `update subscription set plan = 'HOTEL', billing_cycle = 'YEARLY' where tenant_id = $1`,
      [h.tenantId],
    );
    expect(await subscriptionOf(h.tenantId)).toMatchObject({
      plan: 'HOTEL',
      billing_cycle: 'YEARLY',
    });
    mp.approve(h.oldMp);
    expect(await syncSubscriptionPayment(h.tenantId, h.oldId, deps())).toBe('APPROVED');
    // Ainda há uma cobrança mais nova (PENDING): o plano escolhido nela não regride.
    expect(await subscriptionOf(h.tenantId)).toMatchObject({
      plan: 'HOTEL',
      billing_cycle: 'YEARLY',
    });
    const { rows } = await owner.query(
      `select metadata from audit_log where tenant_id = $1 and action = 'subscription.late_payment'`,
      [h.tenantId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.metadata).toMatchObject({ alert: true, planApplied: false });
  });

  it('credita o mês no calendário do hotel perto da virada UTC', async () => {
    const h = await hotel('fuso');
    const trialEnd = new Date('2034-03-01T01:00:00Z');
    await owner.query(
      `update tenant set timezone = 'America/Sao_Paulo', trial_ends_at = $2 where id = $1`,
      [h.tenantId, trialEnd],
    );
    const charge = await createSubscriptionCharge(
      h.headers,
      h.slug,
      { plan: 'POUSADA', billingCycle: 'MONTHLY' },
      deps(),
    );
    await withTenant(h.tenantId, (tx) =>
      approveSubscriptionPayment(tx, h.tenantId, charge.id, new Date('2034-02-25T12:00:00Z')),
    );
    expect((await subscriptionOf(h.tenantId)).current_period_end).toEqual(
      new Date('2034-03-29T01:00:00Z'),
    );
  });

  it('duas aprovações simultâneas de cobranças diferentes creditam os dois períodos', async () => {
    const h = await twoCharges('conc');
    const results = await Promise.all([
      withTenant(h.tenantId, (tx) => approveSubscriptionPayment(tx, h.tenantId, h.oldId, NOW)),
      withTenant(h.tenantId, (tx) => approveSubscriptionPayment(tx, h.tenantId, h.freshId, NOW)),
    ]);
    expect(results).toEqual(['APPROVED', 'APPROVED']);
    const after = await subscriptionOf(h.tenantId);
    // Fim do teste + 1 mês + 1 ano, em qualquer ordem.
    expect(after.current_period_end!.getTime()).toBe(
      addCalendarMonths(addCalendarMonths(TRIAL_END, 1), 12).getTime(),
    );
    expect(after).toMatchObject({ plan: 'HOTEL', billing_cycle: 'YEARLY' });
  });
});

async function notificationsOf(tenantId: string) {
  const { rows } = await owner.query<{
    kind: string;
    dedupe_key: string;
    status: string;
    data: Record<string, unknown>;
  }>(
    `select kind::text, dedupe_key, status::text, data from billing_notification
      where tenant_id = $1 order by created_at, id`,
    [tenantId],
  );
  return rows;
}

describe('crédito de período (creditSubscriptionPeriod)', () => {
  it('Pix aprovado em PAST_DUE grava um PAYMENT_CONFIRMED; aprovar de novo não duplica', async () => {
    const h = await hotel('confirmed');
    await owner.query(`update tenant set status = 'PAST_DUE', trial_ends_at = $2 where id = $1`, [
      h.tenantId,
      new Date(NOW.getTime() - 2 * DAY),
    ]);
    const charge = await createSubscriptionCharge(
      h.headers,
      h.slug,
      { plan: 'POUSADA', billingCycle: 'MONTHLY' },
      deps(),
    );
    const [row] = await rowsOf(h.tenantId);
    mp.approve(row!.provider_payment_id!);
    expect(await syncSubscriptionPayment(h.tenantId, charge.id, deps())).toBe('APPROVED');
    expect((await subscriptionOf(h.tenantId)).status).toBe('ACTIVE');

    const rows = await notificationsOf(h.tenantId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: 'PAYMENT_CONFIRMED',
      dedupe_key: `paid:${charge.id}`,
      status: 'PENDING',
    });
    expect(rows[0]!.data).toMatchObject({ amount: 19900, plan: 'POUSADA' });
    expect(rows[0]!.data.periodEnd).toBe(addCalendarMonths(NOW, 1).toISOString());
    expect(JSON.stringify(rows[0]!.data)).not.toContain('@');

    await expect(
      withTenant(h.tenantId, (tx) => approveSubscriptionPayment(tx, h.tenantId, charge.id, NOW)),
    ).resolves.toBe('ALREADY');
    expect(await notificationsOf(h.tenantId)).toHaveLength(1);
  });

  it('não olha o status da linha: um MANUAL já APPROVED soma mais 1 mês', async () => {
    const h = await hotel('credit');
    const periodEnd = new Date(NOW.getTime() + 10 * DAY);
    await owner.query(`update tenant set status = 'ACTIVE' where id = $1`, [h.tenantId]);
    await owner.query(
      `insert into subscription (tenant_id, plan, billing_cycle, current_period_end, updated_at)
       values ($1, 'POUSADA', 'MONTHLY', $2, now())
       on conflict (tenant_id) do update set current_period_end = excluded.current_period_end`,
      [h.tenantId, periodEnd],
    );
    const { rows } = await owner.query<{ id: string; created_at: Date }>(
      `insert into subscription_payment (id, tenant_id, plan, billing_cycle, amount, method, status,
                                         approved_at)
       values (gen_random_uuid(), $1, 'POUSADA', 'MONTHLY', 19900, 'MANUAL', 'APPROVED', $2)
       returning id, created_at`,
      [h.tenantId, NOW],
    );
    const payment = rows[0]!;

    const result = await withTenant(h.tenantId, (tx) =>
      creditSubscriptionPeriod(
        tx,
        h.tenantId,
        {
          id: payment.id,
          plan: 'POUSADA',
          billingCycle: 'MONTHLY',
          amount: 19900,
          createdAt: payment.created_at,
        },
        NOW,
      ),
    );
    const expected = addCalendarMonths(periodEnd, 1);
    expect(result).toMatchObject({ status: 'ACTIVE', planApplied: true });
    expect(result.periodEnd.getTime()).toBe(expected.getTime());
    expect((await subscriptionOf(h.tenantId)).current_period_end!.getTime()).toBe(
      expected.getTime(),
    );
    const line = await owner.query<{ status: string; period_end: Date }>(
      `select status::text, period_end from subscription_payment where id = $1`,
      [payment.id],
    );
    expect(line.rows[0]!.status).toBe('APPROVED');
    expect(line.rows[0]!.period_end.getTime()).toBe(expected.getTime());
  });
});

describe('cobrança encerrada enquanto o MP criava o Pix', () => {
  it('não devolve QR pagável, guarda o id do MP e cancela o Pix lá', async () => {
    const h = await hotel('race');
    // Outra cobrança encerra esta linha enquanto o MP responde (createPix ainda em voo).
    const racing: PlatformMp = {
      accessToken: 'AT-PLATAFORMA',
      client: Object.assign(Object.create(mp) as FakeMp, {
        createPix: async (token: string, input: CreatePixInput): Promise<MpPayment> => {
          await owner.query(`update subscription_payment set status = 'CANCELLED' where id = $1`, [
            input.externalReference,
          ]);
          return mp.createPix(token, input);
        },
      }),
    };
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let charge;
    try {
      charge = await createSubscriptionCharge(
        h.headers,
        h.slug,
        { plan: 'POUSADA', billingCycle: 'MONTHLY' },
        { now: () => NOW, platform: racing },
      );
    } finally {
      errors.mockRestore();
    }
    expect(charge).toMatchObject({ status: 'CANCELLED', qrCode: null, qrCodeBase64: null });
    const [row] = await rowsOf(h.tenantId);
    expect(row!.status).toBe('CANCELLED');
    expect(row!.qr_code).toBeNull();
    expect(row!.provider_payment_id).toBeTruthy();
    expect(mp.callsTo('cancelPayment').map((c) => c.args[0])).toEqual([row!.provider_payment_id]);
    expect(mp.payments.get(row!.provider_payment_id!)!.status).toBe('cancelled');
  });
});

describe('MP falso do processo', () => {
  it('não recomeça os ids em 1000001 (o id do MP da assinatura é único no banco)', async () => {
    vi.stubEnv('MP_FAKE', '1');
    try {
      const fake = getProcessFakeMp()!;
      const pix = await fake.createPix('t', {
        idempotencyKey: randomUUID(),
        externalReference: 'x',
        amountCents: 100,
        description: 'x',
        expiresAt: NOW,
        notificationUrl: null,
        payer: {
          email: 'a@b.com',
          firstName: 'A',
          lastName: 'B',
          documentType: 'CPF',
          document: '52998224725',
        },
      });
      expect(pix.id).not.toBe('1000001');
      expect(pix.id).toMatch(/^\d{7,15}$/);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
