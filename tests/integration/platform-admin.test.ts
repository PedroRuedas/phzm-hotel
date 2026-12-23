import { randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Antes do primeiro `sealSecret`: o documento de cobrança é cifrado com esta chave.
process.env.PAYMENTS_ENCRYPTION_KEY = randomBytes(32).toString('base64');

let requestHeaders = new Headers();
vi.mock('next/headers', () => ({ headers: async () => requestHeaders }));
const revalidated: string[] = [];
vi.mock('next/cache', () => ({ revalidatePath: (path: string) => revalidated.push(path) }));

import {
  cancelCardSubscriptionAdminAction,
  confirmManualPaymentAction,
  extendTrialAction,
  setFounderDiscountAction,
} from '@/app/admin/assinaturas/actions';
import AdminSubscriptionsPage from '@/app/admin/assinaturas/page';
import { startCardSubscription } from '@/modules/billing/card-subscription';
import {
  cancelCardSubscriptionAdmin,
  confirmManualPayment,
  extendTrial,
  listSubscriptionsOverview,
  requirePlatformAdmin,
  setFounderDiscount,
  TRIAL_EXTENSION_CARD_BLOCKED,
  TrialAlreadyEndedByPaymentError,
} from '@/modules/billing/platform-admin';
import { setPlatformMpForTests, type PlatformMp } from '@/modules/billing/platform-mp';
import { SUBSCRIPTION_ALERT_LABEL } from '@/modules/billing/subscription-alerts';
import { findUserIdByEmail } from '@/modules/billing/platform-admin-id';
import { createSubscriptionCharge, saveBillingDocument } from '@/modules/billing/subscription';
import { FakeMp } from '@/modules/payments/mp/fake-client';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { NotFoundError } from '@/server/auth/errors';
import { db } from '@/server/db/client';
import { withTenant } from '@/server/db/tenant';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { deleteTenantAsOwner } from '../setup/factories';

const PASSWORD = 'senha-super-segura';
const DAY = 24 * 60 * 60 * 1000;
const TAG = randomUUID().slice(0, 8);
const ADMIN_EMAIL = `admin-plataforma-${TAG}@example.com`;
const ORIGINAL_ADMINS = process.env.PLATFORM_ADMIN_USER_IDS;

let owner: pg.Client;
let adminHeaders: Headers;
let adminUserId: string;
const tenants: string[] = [];

type Hotel = { tenantId: string; slug: string; headers: Headers };

async function hotel(label: string): Promise<Hotel> {
  const suffix = `padm-${label}-${TAG}`;
  const email = `${suffix}@example.com`;
  const slug = `hotel-${suffix}`;
  const reg = await registerHotel({
    acceptTerms: true,
    ownerName: 'Carla Mendes',
    email,
    password: PASSWORD,
    hotelName: `Pousada ${suffix}`,
    slug,
  });
  tenants.push(reg.tenantId);
  return { tenantId: reg.tenantId, slug, headers: await signInHeaders(email, PASSWORD) };
}

/** Põe o hotel no estado pedido mexendo só nas datas (o status vem do tick ou da ação). */
async function setDates(
  tenantId: string,
  trialEndsAt: Date,
  status: string,
  currentPeriodEnd: Date | null = null,
) {
  await owner.query(
    `update tenant set trial_ends_at = $2, status = $3::tenant_status where id = $1`,
    [tenantId, trialEndsAt, status],
  );
  await owner.query(`update subscription set current_period_end = $2 where tenant_id = $1`, [
    tenantId,
    currentPeriodEnd,
  ]);
}

async function tenantRow(tenantId: string) {
  const { rows } = await owner.query<{ status: string; trial_ends_at: Date }>(
    `select status::text, trial_ends_at from tenant where id = $1`,
    [tenantId],
  );
  return rows[0]!;
}

async function auditOf(tenantId: string, action: string) {
  const { rows } = await owner.query<{ actor_user_id: string | null; metadata: unknown }>(
    `select actor_user_id, metadata from audit_log where tenant_id = $1 and action = $2`,
    [tenantId, action],
  );
  return rows;
}

/** redirect()/notFound() do Next lançam um erro com `digest`. */
async function digestOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    return (error as { digest?: string }).digest ?? String(error);
  }
  return 'não lançou';
}

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
  const res = await getAuth().api.signUpEmail({
    body: { name: 'Admin da plataforma', email: ADMIN_EMAIL, password: PASSWORD },
  });
  adminUserId = res.user.id;
  adminHeaders = await signInHeaders(ADMIN_EMAIL, PASSWORD);
  // Espaços e entradas vazias são ignorados.
  process.env.PLATFORM_ADMIN_USER_IDS = ` , ${randomUUID()},  ${adminUserId} ,,`;
});

afterAll(async () => {
  process.env.PLATFORM_ADMIN_USER_IDS = ORIGINAL_ADMINS;
  for (const id of tenants) await deleteTenantAsOwner(owner, id);
  await owner.query(`delete from "user" where email like $1`, [`%-${TAG}@example.com`]);
  await owner.end();
  await db.$disconnect();
});

describe('requirePlatformAdmin', () => {
  it('sem sessão → NotFoundError', async () => {
    await expect(requirePlatformAdmin(new Headers())).rejects.toBeInstanceOf(NotFoundError);
    await expect(listSubscriptionsOverview(new Headers())).rejects.toBeInstanceOf(NotFoundError);
  });

  it('Dono de hotel fora da lista → NotFoundError, também nas ações', async () => {
    const h = await hotel('dono');
    await expect(requirePlatformAdmin(h.headers)).rejects.toBeInstanceOf(NotFoundError);
    await expect(listSubscriptionsOverview(h.headers)).rejects.toBeInstanceOf(NotFoundError);
    await expect(extendTrial(h.headers, { tenantId: h.tenantId, days: 10 })).rejects.toBeInstanceOf(
      NotFoundError,
    );
    await expect(
      setFounderDiscount(h.headers, { tenantId: h.tenantId, on: true }),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      confirmManualPayment(h.headers, {
        tenantId: h.tenantId,
        plan: 'POUSADA',
        billingCycle: 'MONTHLY',
        amount: 19900,
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(await auditOf(h.tenantId, 'subscription.trial_extended')).toHaveLength(0);
  });

  it('o id da lista passa', async () => {
    expect(await requirePlatformAdmin(adminHeaders)).toEqual({
      userId: adminUserId,
      email: ADMIN_EMAIL,
    });
  });

  it('o mesmo e-mail em outro id de usuário é recusado (o e-mail não é verificado)', async () => {
    const email = `admin-trocado-${TAG}@example.com`;
    const first = await getAuth().api.signUpEmail({
      body: { name: 'Admin antigo', email, password: PASSWORD },
    });
    const saved = process.env.PLATFORM_ADMIN_USER_IDS;
    try {
      process.env.PLATFORM_ADMIN_USER_IDS = first.user.id;
      // A conta listada troca de e-mail (ou some); outra pessoa cadastra o e-mail antigo.
      await owner.query(`update "user" set email = $2 where id = $1`, [
        first.user.id,
        `admin-antigo-${TAG}@example.com`,
      ]);
      const other = await getAuth().api.signUpEmail({
        body: { name: 'Outra pessoa', email, password: PASSWORD },
      });
      expect(other.user.id).not.toBe(first.user.id);
      const otherHeaders = await signInHeaders(email, PASSWORD);
      await expect(requirePlatformAdmin(otherHeaders)).rejects.toBeInstanceOf(NotFoundError);
      await expect(listSubscriptionsOverview(otherHeaders)).rejects.toBeInstanceOf(NotFoundError);
      // O dono do id continua admin com o e-mail novo.
      const firstHeaders = await signInHeaders(`admin-antigo-${TAG}@example.com`, PASSWORD);
      expect((await requirePlatformAdmin(firstHeaders)).userId).toBe(first.user.id);
    } finally {
      process.env.PLATFORM_ADMIN_USER_IDS = saved;
    }
  });

  it('lista vazia ou ausente: ninguém é administrador', async () => {
    const saved = process.env.PLATFORM_ADMIN_USER_IDS;
    try {
      process.env.PLATFORM_ADMIN_USER_IDS = '';
      await expect(requirePlatformAdmin(adminHeaders)).rejects.toBeInstanceOf(NotFoundError);
      process.env.PLATFORM_ADMIN_USER_IDS = ' , ,';
      await expect(requirePlatformAdmin(adminHeaders)).rejects.toBeInstanceOf(NotFoundError);
      delete process.env.PLATFORM_ADMIN_USER_IDS;
      await expect(requirePlatformAdmin(adminHeaders)).rejects.toBeInstanceOf(NotFoundError);
    } finally {
      process.env.PLATFORM_ADMIN_USER_IDS = saved;
    }
  });
});

describe('página /admin/assinaturas', () => {
  it('sem sessão e com Dono de hotel: notFound(), igual a rota inexistente', async () => {
    const h = await hotel('pagina');
    requestHeaders = new Headers();
    expect(await digestOf(() => AdminSubscriptionsPage())).toBe('NEXT_HTTP_ERROR_FALLBACK;404');
    requestHeaders = h.headers;
    expect(await digestOf(() => AdminSubscriptionsPage())).toBe('NEXT_HTTP_ERROR_FALLBACK;404');
  });

  it('o administrador vê a página', async () => {
    requestHeaders = adminHeaders;
    expect(await digestOf(() => AdminSubscriptionsPage())).toBe('não lançou');
  });
});

describe('listSubscriptionsOverview', () => {
  it('mostra datas locais e somente alertas recentes de cobrança por hotel', async () => {
    const a = await hotel('alertas');
    const b = await hotel('sem-alertas');
    const instant = new Date('2034-01-20T03:30:00Z');
    await owner.query(
      `update tenant set timezone = 'America/Rio_Branco', trial_ends_at = $2 where id = $1`,
      [a.tenantId, instant],
    );
    await owner.query(`update subscription set current_period_end = $2 where tenant_id = $1`, [
      a.tenantId,
      instant,
    ]);
    const now = Date.now();
    for (const [action, alert, days] of [
      ['subscription.late_payment', true, 3],
      ['subscription.reference_mismatch', true, 2],
      ['subscription.amount_mismatch', true, 1],
      ['subscription.amount_mismatch', true, 31],
      ['subscription.reference_mismatch', false, 0],
      ['subscription.paid', true, 0],
    ] as const) {
      await owner.query(
        `insert into audit_log (id, tenant_id, action, entity, metadata, created_at)
        values (gen_random_uuid(), $1, $2, 'subscription_payment', $3::jsonb, $4)`,
        [a.tenantId, action, JSON.stringify({ alert }), new Date(now - days * DAY)],
      );
    }
    const list = await listSubscriptionsOverview(adminHeaders);
    expect(list.find((r) => r.tenantId === a.tenantId)).toMatchObject({
      timezone: 'America/Rio_Branco',
      alertCount: 3,
      lastAlertAction: 'subscription.amount_mismatch',
      lastAlertAt: new Date(now - DAY),
    });
    expect(list.find((r) => r.tenantId === b.tenantId)).toMatchObject({
      alertCount: 0,
      lastAlertAction: null,
      lastAlertAt: null,
    });
    expect(await db.auditLog.findMany({ where: { tenantId: a.tenantId } })).toHaveLength(0);
    requestHeaders = adminHeaders;
    const markup = renderToStaticMarkup(await AdminSubscriptionsPage());
    expect(markup).toContain('America/Rio_Branco');
    expect(markup).toContain('19/01/2034');
    expect(markup).toContain('Alertas de cobrança (últimos 30 dias)');
    expect(markup).toContain('Divergência de valor');
  });

  it('conta e rotula os alertas do cartão (6B) no bloco de alertas de cobrança', async () => {
    const a = await hotel('alertas-cartao');
    const b = await hotel('alertas-dobro');
    const now = Date.now();
    const insert = (tenantId: string, action: string, metadata: object, hoursAgo: number) =>
      owner.query(
        `insert into audit_log (id, tenant_id, action, entity, metadata, created_at)
        values (gen_random_uuid(), $1, $2, 'subscription_payment', $3::jsonb, $4)`,
        [tenantId, action, JSON.stringify(metadata), new Date(now - hoursAgo * 60 * 60 * 1000)],
      );
    await insert(a.tenantId, 'subscription.card_late_payment', { alert: true }, 5);
    await insert(a.tenantId, 'subscription.card_amount_pending', { alert: true }, 4);
    await insert(a.tenantId, 'subscription.card_amount_pending', { alert: false }, 3);
    await insert(a.tenantId, 'subscription.card_amount_mismatch', { alert: true }, 2);
    await insert(
      b.tenantId,
      'subscription.double_charge_possible',
      { alert: true, reason: 'card_start_stale' },
      1,
    );

    const list = await listSubscriptionsOverview(adminHeaders);
    expect(list.find((r) => r.tenantId === a.tenantId)).toMatchObject({
      alertCount: 3,
      lastAlertAction: 'subscription.card_amount_mismatch',
    });
    expect(list.find((r) => r.tenantId === b.tenantId)).toMatchObject({
      alertCount: 1,
      lastAlertAction: 'subscription.double_charge_possible',
    });
    requestHeaders = adminHeaders;
    const markup = renderToStaticMarkup(await AdminSubscriptionsPage());
    expect(markup).toContain(SUBSCRIPTION_ALERT_LABEL['subscription.card_amount_mismatch']);
    expect(markup).toContain(SUBSCRIPTION_ALERT_LABEL['subscription.double_charge_possible']);
  });

  it('o administrador vê os hotéis de dois tenants', async () => {
    const a = await hotel('lista-a');
    const b = await hotel('lista-b');
    const list = await listSubscriptionsOverview(adminHeaders);
    const rowA = list.find((r) => r.tenantId === a.tenantId);
    const rowB = list.find((r) => r.tenantId === b.tenantId);
    expect(rowA).toMatchObject({
      slug: a.slug,
      status: 'TRIAL',
      plan: 'POUSADA',
      founderDiscount: false,
      activeRooms: 0,
      pendingAmount: null,
      currentPeriodEnd: null,
    });
    expect(rowA!.trialEndsAt).toBeInstanceOf(Date);
    expect(rowB).toMatchObject({ slug: b.slug, name: `Pousada padm-lista-b-${TAG}` });
  });
});

describe('confirmManualPayment', () => {
  it('leva PAST_DUE → ACTIVE com um pagamento MANUAL aprovado e audita o admin sem e-mail', async () => {
    const h = await hotel('manual');
    await setDates(h.tenantId, new Date(Date.now() - 3 * DAY), 'PAST_DUE');

    const result = await confirmManualPayment(adminHeaders, {
      tenantId: h.tenantId,
      plan: 'POUSADA',
      billingCycle: 'MONTHLY',
      amount: 19900,
    });
    expect(result.status).toBe('ACTIVE');
    expect((await tenantRow(h.tenantId)).status).toBe('ACTIVE');

    const { rows } = await owner.query<{
      id: string;
      method: string;
      status: string;
      amount: number;
      period_end: Date | null;
    }>(
      `select id, method::text, status::text, amount, period_end
         from subscription_payment where tenant_id = $1`,
      [h.tenantId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ method: 'MANUAL', status: 'APPROVED', amount: 19900 });
    expect(rows[0]!.id).toBe(result.paymentId);
    expect(rows[0]!.period_end!.getTime()).toBeGreaterThan(Date.now() + 27 * DAY);

    const audit = await auditOf(h.tenantId, 'subscription.manual_confirmed');
    expect(audit).toHaveLength(1);
    expect(audit[0]!.actor_user_id).toBe(adminUserId);
    expect(JSON.stringify(audit)).not.toContain(ADMIN_EMAIL);
  });

  it('encerra o Pix pendente do hotel antes de aprovar o manual', async () => {
    const h = await hotel('manual-pend');
    await saveBillingDocument(h.headers, h.slug, { document: '529.982.247-25' });
    const mp = new FakeMp({ idBase: 7_000_000_000 + Math.floor(Math.random() * 1_000_000_000) });
    const platform: PlatformMp = { client: mp, accessToken: 'AT-PLATAFORMA' };
    const pix = await createSubscriptionCharge(
      h.headers,
      h.slug,
      { plan: 'ESSENCIAL', billingCycle: 'MONTHLY' },
      { platform },
    );

    await confirmManualPayment(
      adminHeaders,
      { tenantId: h.tenantId, plan: 'ESSENCIAL', billingCycle: 'MONTHLY', amount: 9900 },
      { platform },
    );
    const { rows } = await owner.query<{ id: string; status: string; method: string }>(
      `select id, status::text, method::text from subscription_payment where tenant_id = $1`,
      [h.tenantId],
    );
    expect(rows.find((r) => r.id === pix.id)?.status).toBe('CANCELLED');
    expect(rows.filter((r) => r.method === 'MANUAL' && r.status === 'APPROVED')).toHaveLength(1);
  });

  it('uma chave repetida em ações concorrentes credita apenas um período', async () => {
    const h = await hotel('manual-dup');
    const now = new Date('2034-01-31T12:00:00Z');
    await setDates(h.tenantId, new Date(now.getTime() - 3 * DAY), 'PAST_DUE');
    const input = {
      tenantId: h.tenantId,
      plan: 'POUSADA',
      billingCycle: 'MONTHLY',
      amount: 19900,
      idempotencyKey: randomUUID(),
    };
    const results = await Promise.all([
      confirmManualPayment(adminHeaders, input, { now: () => now }),
      confirmManualPayment(adminHeaders, input, { now: () => now }),
    ]);
    expect(results[0]).toEqual(results[1]);
    const { rows } = await owner.query(
      `select id, period_end from subscription_payment where tenant_id = $1`,
      [h.tenantId],
    );
    expect(rows).toEqual([
      { id: results[0]!.paymentId, period_end: new Date('2034-02-28T12:00:00Z') },
    ]);
    expect(await auditOf(h.tenantId, 'subscription.manual_confirmed')).toHaveLength(1);

    // A action usa a mesma chave do formulário, inclusive numa repetição posterior.
    requestHeaders = adminHeaders;
    const form = new FormData();
    for (const [key, value] of Object.entries(input)) form.set(key, String(value));
    form.set('amount', '199,00');
    const response = await confirmManualPaymentAction(null, form);
    expect(response).toMatchObject({ ok: true, nextIdempotencyKey: expect.any(String) });
    expect(response.nextIdempotencyKey).not.toBe(input.idempotencyKey);
    form.set('idempotencyKey', response.nextIdempotencyKey!);
    form.set('amount', 'inválido');
    expect(await confirmManualPaymentAction(response, form)).toMatchObject({
      ok: false,
      nextIdempotencyKey: response.nextIdempotencyKey,
    });
    expect(await auditOf(h.tenantId, 'subscription.manual_confirmed')).toHaveLength(1);
    await confirmManualPayment(
      adminHeaders,
      { ...input, idempotencyKey: randomUUID() },
      { now: () => now },
    );
    expect(await auditOf(h.tenantId, 'subscription.manual_confirmed')).toHaveLength(2);
    revalidated.length = 0;
  });

  it('valida a entrada: valor inteiro positivo em centavos e hotel existente', async () => {
    const h = await hotel('manual-zod');
    for (const amount of [0, -100, 99.5]) {
      await expect(
        confirmManualPayment(adminHeaders, {
          tenantId: h.tenantId,
          plan: 'POUSADA',
          billingCycle: 'MONTHLY',
          amount,
        }),
      ).rejects.toThrow();
    }
    await expect(
      confirmManualPayment(adminHeaders, {
        tenantId: randomUUID(),
        plan: 'POUSADA',
        billingCycle: 'MONTHLY',
        amount: 19900,
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
    const { rows } = await owner.query(`select 1 from subscription_payment where tenant_id = $1`, [
      h.tenantId,
    ]);
    expect(rows).toHaveLength(0);
  });
});

describe('extendTrial', () => {
  it('em RESTRICTED, somar dias ao fim do teste volta para TRIAL (D8)', async () => {
    const h = await hotel('estende');
    const trialEnd = new Date(Date.now() - 20 * DAY);
    await setDates(h.tenantId, trialEnd, 'RESTRICTED');

    const result = await extendTrial(adminHeaders, { tenantId: h.tenantId, days: 30 });
    expect(result.status).toBe('TRIAL');
    const row = await tenantRow(h.tenantId);
    expect(row.status).toBe('TRIAL');
    expect(row.trial_ends_at.getTime()).toBe(trialEnd.getTime() + 30 * DAY);

    const audit = await auditOf(h.tenantId, 'subscription.trial_extended');
    expect(audit).toHaveLength(1);
    expect(audit[0]!.actor_user_id).toBe(adminUserId);
    expect(audit[0]!.metadata).toMatchObject({ days: 30, from: 'RESTRICTED', to: 'TRIAL' });
  });

  it('recusa estender o teste de hotel com período pago, inclusive pela action', async () => {
    const h = await hotel('teste-pago');
    await setDates(h.tenantId, new Date(Date.now() - DAY), 'ACTIVE', new Date(Date.now() + DAY));
    const before = await tenantRow(h.tenantId);
    await expect(
      extendTrial(adminHeaders, { tenantId: h.tenantId, days: 5 }),
    ).rejects.toBeInstanceOf(TrialAlreadyEndedByPaymentError);
    requestHeaders = adminHeaders;
    const form = new FormData();
    form.set('tenantId', h.tenantId);
    form.set('days', '5');
    expect(await extendTrialAction(null, form)).toMatchObject({
      ok: false,
      error: 'Este hotel já tem período pago; não é possível estender o teste.',
    });
    expect(await tenantRow(h.tenantId)).toEqual(before);
    expect(await auditOf(h.tenantId, 'subscription.trial_extended')).toHaveLength(0);
  });

  it('dias fora de 1..60 são recusados sem gravar', async () => {
    const h = await hotel('estende-zod');
    const before = await tenantRow(h.tenantId);
    for (const days of [0, 61, 1.5]) {
      await expect(extendTrial(adminHeaders, { tenantId: h.tenantId, days })).rejects.toThrow();
    }
    expect(await tenantRow(h.tenantId)).toEqual(before);
  });
});

describe('setFounderDiscount', () => {
  it('cancela Pix válido ao mudar fundador nas duas direções e mantém quando não muda', async () => {
    const h = await hotel('fundador-pend');
    await saveBillingDocument(h.headers, h.slug, { document: '529.982.247-25' });
    const mp = new FakeMp({ idBase: 8_000_000_000 + Math.floor(Math.random() * 1_000_000_000) });
    const platform = { client: mp, accessToken: 'AT-PLATAFORMA' };
    const charge = () =>
      createSubscriptionCharge(
        h.headers,
        h.slug,
        { plan: 'POUSADA', billingCycle: 'MONTHLY' },
        { platform },
      );
    const first = await charge();
    await setFounderDiscount(adminHeaders, { tenantId: h.tenantId, on: false }, { platform });
    expect((await charge()).id).toBe(first.id);
    expect(mp.callsTo('cancelPayment')).toHaveLength(0);
    await setFounderDiscount(adminHeaders, { tenantId: h.tenantId, on: true }, { platform });
    const half = await charge();
    expect(half).toMatchObject({ amount: 9950, status: 'PENDING' });
    expect(half.id).not.toBe(first.id);
    await setFounderDiscount(adminHeaders, { tenantId: h.tenantId, on: false }, { platform });
    const full = await charge();
    expect(full).toMatchObject({ amount: 19900, status: 'PENDING' });
    const { rows } = await owner.query(
      `select id, status::text, provider_payment_id from subscription_payment where tenant_id = $1`,
      [h.tenantId],
    );
    for (const id of [first.id, half.id]) {
      const row = rows.find((r) => r.id === id);
      expect(row.status).toBe('CANCELLED');
      expect(mp.payments.get(row.provider_payment_id)?.status).toBe('cancelled');
    }
    expect(mp.callsTo('cancelPayment')).toHaveLength(2);
    expect(
      (await auditOf(h.tenantId, 'subscription.pix_cancelled')).map((a) => a.metadata),
    ).toEqual([{ reason: 'founder_changed' }, { reason: 'founder_changed' }]);
  });

  it('preserva o Pix vencido ainda aguardando a varredura quando muda fundador', async () => {
    const h = await hotel('fundador-vencido');
    await saveBillingDocument(h.headers, h.slug, { document: '529.982.247-25' });
    const mp = new FakeMp({ idBase: 8_000_000_000 + Math.floor(Math.random() * 1_000_000_000) });
    const platform = { client: mp, accessToken: 'AT-PLATAFORMA' };
    const now = new Date('2034-04-10T12:00:00Z');
    const pix = await createSubscriptionCharge(
      h.headers,
      h.slug,
      { plan: 'POUSADA', billingCycle: 'MONTHLY' },
      { platform, now: () => now },
    );
    await setFounderDiscount(
      adminHeaders,
      { tenantId: h.tenantId, on: true },
      { platform, now: () => new Date(now.getTime() + DAY + 1) },
    );
    const { rows } = await owner.query(
      `select status::text from subscription_payment where id = $1`,
      [pix.id],
    );
    expect(rows[0]).toEqual({ status: 'PENDING' });
    expect(mp.callsTo('cancelPayment')).toHaveLength(0);
    expect(await auditOf(h.tenantId, 'subscription.pix_cancelled')).toHaveLength(0);
  });

  it('ligado, a próxima cobrança custa a metade', async () => {
    const h = await hotel('fundador');
    await setFounderDiscount(adminHeaders, { tenantId: h.tenantId, on: true });
    await saveBillingDocument(h.headers, h.slug, { document: '529.982.247-25' });
    const mp = new FakeMp({ idBase: 8_000_000_000 + Math.floor(Math.random() * 1_000_000_000) });
    const charge = await createSubscriptionCharge(
      h.headers,
      h.slug,
      { plan: 'POUSADA', billingCycle: 'MONTHLY' },
      { platform: { client: mp, accessToken: 'AT-PLATAFORMA' } },
    );
    expect(charge.amount).toBe(9950);

    const list = await listSubscriptionsOverview(adminHeaders);
    expect(list.find((r) => r.tenantId === h.tenantId)).toMatchObject({
      founderDiscount: true,
      pendingAmount: 9950,
    });
    const audit = await auditOf(h.tenantId, 'subscription.founder_changed');
    expect(audit).toHaveLength(1);
    expect(audit[0]!.actor_user_id).toBe(adminUserId);
    expect(audit[0]!.metadata).toMatchObject({ on: true });

    await setFounderDiscount(
      adminHeaders,
      { tenantId: h.tenantId, on: false },
      { platform: { client: mp, accessToken: 'AT-PLATAFORMA' } },
    );
    const { rows } = await owner.query<{ founder_discount: boolean }>(
      `select founder_discount from subscription where tenant_id = $1`,
      [h.tenantId],
    );
    expect(rows[0]!.founder_discount).toBe(false);
  });
});

describe('RLS continua sem a função', () => {
  it('o app não lê subscriptions de outro tenant', async () => {
    const a = await hotel('rls-a');
    const b = await hotel('rls-b');
    const seen = await withTenant(a.tenantId, (tx) =>
      tx.subscription.findMany({ select: { tenantId: true } }),
    );
    expect(seen.map((s) => s.tenantId)).toEqual([a.tenantId]);
    const cross = await withTenant(a.tenantId, (tx) =>
      tx.subscription.findMany({ where: { tenantId: b.tenantId } }),
    );
    expect(cross).toHaveLength(0);
    // Sem contexto de hotel, nada.
    expect(await db.subscription.findMany({ where: { tenantId: b.tenantId } })).toHaveLength(0);
  });
});

describe('actions da tela', () => {
  it('o administrador usa as actions e recebe a mensagem; entrada inválida vira aviso', async () => {
    const h = await hotel('actions');
    requestHeaders = adminHeaders;
    const form = new FormData();
    form.set('tenantId', h.tenantId);
    form.set('days', '5');
    expect(await extendTrialAction(null, form)).toMatchObject({
      ok: true,
      message: 'Teste estendido em 5 dias.',
    });
    form.set('days', '61');
    expect(await extendTrialAction(null, form)).toMatchObject({
      ok: false,
      error: 'Confira os campos e tente de novo.',
    });
    const founder = new FormData();
    founder.set('tenantId', h.tenantId);
    founder.set('on', 'true');
    expect(await setFounderDiscountAction(null, founder)).toMatchObject({
      ok: true,
      message: 'Preço de fundador ligado.',
    });
    expect(revalidated).toEqual(['/admin/assinaturas', '/admin/assinaturas']);
  });
});

describe('pnpm admin:id (findUserIdByEmail)', () => {
  it('acha o id pelo e-mail, sem diferença de maiúsculas; sem conta, null', async () => {
    expect(await findUserIdByEmail(owner, `  ${ADMIN_EMAIL.toUpperCase()} `)).toBe(adminUserId);
    expect(await findUserIdByEmail(owner, `ninguem-${TAG}@example.com`)).toBeNull();
    expect(await findUserIdByEmail(owner, '   ')).toBeNull();
  });
});

describe('cartão no admin (Fase 6B)', () => {
  const ORIGINAL_CARD_FLAG = process.env.MP_PLATFORM_CARD_ENABLED;
  const mp = new FakeMp({ idBase: 9_000_000_000 + Math.floor(Math.random() * 1_000_000_000) });
  const platform: PlatformMp = { client: mp, accessToken: 'AT-PLATAFORMA' };

  afterAll(() => {
    process.env.MP_PLATFORM_CARD_ENABLED = ORIGINAL_CARD_FLAG;
    setPlatformMpForTests(undefined);
  });

  type CardHotel = Hotel & { cardId: string; preapprovalId: string };

  /** Hotel com cartão POUSADA mensal (R$ 199,00) autorizado no fake e no banco. */
  async function hotelWithCard(label: string): Promise<CardHotel> {
    const h = await hotel(label);
    await saveBillingDocument(h.headers, h.slug, { document: '529.982.247-25' });
    process.env.MP_PLATFORM_CARD_ENABLED = '1';
    try {
      await startCardSubscription(
        h.headers,
        h.slug,
        { plan: 'POUSADA', cycle: 'MONTHLY', payerEmail: 'dono@mp.com' },
        { platform, appUrl: 'https://phzm.example.com' },
      );
    } finally {
      process.env.MP_PLATFORM_CARD_ENABLED = ORIGINAL_CARD_FLAG;
    }
    const { rows } = await owner.query<{ id: string; preapproval_id: string }>(
      `select id, preapproval_id from card_preapproval where tenant_id = $1`,
      [h.tenantId],
    );
    const card = rows[0]!;
    mp.fakeAuthorizePreapproval(card.preapproval_id);
    await owner.query(
      `update card_preapproval set status = 'AUTHORIZED', authorized_at = now(), init_point = null
        where id = $1`,
      [card.id],
    );
    return { ...h, cardId: card.id, preapprovalId: card.preapproval_id };
  }

  async function cardRow(cardId: string) {
    const { rows } = await owner.query<{
      status: string;
      card_amount: number;
      card_amount_pending: number | null;
      cancelled_at: Date | null;
    }>(
      `select status::text, card_amount, card_amount_pending, cancelled_at
         from card_preapproval where id = $1`,
      [cardId],
    );
    return rows[0]!;
  }

  it('sem sessão e com Dono fora da lista: o cancelamento do admin é recusado', async () => {
    const h = await hotelWithCard('cartao-recusa');
    await expect(
      cancelCardSubscriptionAdmin(new Headers(), { tenantId: h.tenantId }, { platform }),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      cancelCardSubscriptionAdmin(h.headers, { tenantId: h.tenantId }, { platform }),
    ).rejects.toBeInstanceOf(NotFoundError);

    const form = new FormData();
    form.set('tenantId', h.tenantId);
    requestHeaders = new Headers();
    expect(await digestOf(() => cancelCardSubscriptionAdminAction(null, form))).toBe(
      'NEXT_HTTP_ERROR_FALLBACK;404',
    );
    requestHeaders = h.headers;
    expect(await digestOf(() => cancelCardSubscriptionAdminAction(null, form))).toBe(
      'NEXT_HTTP_ERROR_FALLBACK;404',
    );

    expect(mp.preapprovals.get(h.preapprovalId)?.status).toBe('authorized');
    expect((await cardRow(h.cardId)).status).toBe('AUTHORIZED');
    expect(await auditOf(h.tenantId, 'subscription.card_cancelled')).toHaveLength(0);
  });

  it('o admin cancela: CANCELLED no fake e no banco, audit {by: admin}, período igual', async () => {
    const h = await hotelWithCard('cartao-cancela');
    const periodEnd = new Date(Date.now() + 20 * DAY);
    await owner.query(`update subscription set current_period_end = $2 where tenant_id = $1`, [
      h.tenantId,
      periodEnd,
    ]);
    const before = await tenantRow(h.tenantId);

    expect(
      await cancelCardSubscriptionAdmin(adminHeaders, { tenantId: h.tenantId }, { platform }),
    ).toBe('CANCELLED');
    expect(mp.preapprovals.get(h.preapprovalId)?.status).toBe('cancelled');
    const row = await cardRow(h.cardId);
    expect(row.status).toBe('CANCELLED');
    expect(row.cancelled_at).toBeInstanceOf(Date);

    const audit = await auditOf(h.tenantId, 'subscription.card_cancelled');
    expect(audit).toHaveLength(1);
    expect(audit[0]!.actor_user_id).toBe(adminUserId);
    expect(audit[0]!.metadata).toMatchObject({ by: 'admin' });
    expect(JSON.stringify(audit)).not.toContain(ADMIN_EMAIL);

    expect(await tenantRow(h.tenantId)).toEqual(before);
    const { rows } = await owner.query<{ current_period_end: Date }>(
      `select current_period_end from subscription where tenant_id = $1`,
      [h.tenantId],
    );
    expect(rows[0]!.current_period_end.getTime()).toBe(periodEnd.getTime());
  });

  it('a action do admin cancela e devolve a mensagem', async () => {
    const h = await hotelWithCard('cartao-action');
    setPlatformMpForTests(platform);
    try {
      requestHeaders = adminHeaders;
      const form = new FormData();
      form.set('tenantId', h.tenantId);
      expect(await cancelCardSubscriptionAdminAction(null, form)).toMatchObject({
        ok: true,
        message: 'Cobrança automática cancelada.',
      });
      expect((await cardRow(h.cardId)).status).toBe('CANCELLED');
      // Já cancelado: nada a fazer, sem erro.
      expect(await cancelCardSubscriptionAdminAction(null, form)).toMatchObject({
        ok: true,
        message: 'Este hotel não tem cobrança automática ativa.',
      });
    } finally {
      setPlatformMpForTests(undefined);
    }
  });

  it('extendTrial com cartão AUTHORIZED sem cobrança é recusado; com uma cobrança aprovada, estende', async () => {
    const h = await hotelWithCard('cartao-estende');
    const before = await tenantRow(h.tenantId);
    await expect(extendTrial(adminHeaders, { tenantId: h.tenantId, days: 10 })).rejects.toThrow(
      TRIAL_EXTENSION_CARD_BLOCKED,
    );
    expect(TRIAL_EXTENSION_CARD_BLOCKED).toBe(
      'Cancele a cobrança automática antes de estender o teste.',
    );
    expect(await tenantRow(h.tenantId)).toEqual(before);
    expect(await auditOf(h.tenantId, 'subscription.trial_extended')).toHaveLength(0);

    // A action mostra a frase ao admin.
    requestHeaders = adminHeaders;
    const form = new FormData();
    form.set('tenantId', h.tenantId);
    form.set('days', '10');
    expect(await extendTrialAction(null, form)).toMatchObject({
      ok: false,
      error: TRIAL_EXTENSION_CARD_BLOCKED,
    });

    await owner.query(
      `insert into subscription_payment
         (id, tenant_id, plan, billing_cycle, amount, method, status, approved_at,
          period_start, period_end)
       values (gen_random_uuid(), $1, 'POUSADA', 'MONTHLY', 19900, 'CARD_MP', 'APPROVED', now(),
               now(), now() + interval '30 days')`,
      [h.tenantId],
    );
    const result = await extendTrial(adminHeaders, { tenantId: h.tenantId, days: 10 });
    expect(result.trialEndsAt.getTime()).toBe(before.trial_ends_at.getTime() + 10 * DAY);
  });

  it('fundador com cartão AUTHORIZED: o MP recebe a metade e o card_amount muda', async () => {
    const h = await hotelWithCard('cartao-fundador');
    const callsBefore = mp.callsTo('updatePreapproval').length;
    await setFounderDiscount(adminHeaders, { tenantId: h.tenantId, on: true }, { platform });

    const updates = mp.callsTo('updatePreapproval').slice(callsBefore);
    expect(updates).toHaveLength(1);
    expect(updates[0]!.args).toEqual([h.preapprovalId, { amountCents: 9950 }]);
    expect(mp.preapprovals.get(h.preapprovalId)?.amountCents).toBe(9950);
    expect(await cardRow(h.cardId)).toMatchObject({ card_amount: 9950, card_amount_pending: null });

    const changed = await auditOf(h.tenantId, 'subscription.card_amount_changed');
    expect(changed).toHaveLength(1);
    expect(changed[0]!.actor_user_id).toBe(adminUserId);
    expect(changed[0]!.metadata).toMatchObject({ from: 19900, to: 9950, plan: 'POUSADA' });
    expect(await auditOf(h.tenantId, 'subscription.card_amount_pending')).toHaveLength(0);
  });

  it('fundador com cartão e Pix pendente: cancela o Pix e atualiza o valor do cartão', async () => {
    const h = await hotelWithCard('cartao-fundador-pix');
    const providerPaymentId = `pix-${randomUUID()}`;
    const { rows: inserted } = await owner.query<{ id: string }>(
      `insert into subscription_payment
         (id, tenant_id, plan, billing_cycle, amount, method, status, provider_payment_id,
          expires_at)
       values (gen_random_uuid(), $1, 'POUSADA', 'MONTHLY', 19900, 'PIX_MP', 'PENDING', $2,
               now() + interval '1 day')
       returning id`,
      [h.tenantId, providerPaymentId],
    );
    const cancelsBefore = mp.callsTo('cancelPayment').length;

    const result = await setFounderDiscount(
      adminHeaders,
      { tenantId: h.tenantId, on: true },
      { platform },
    );
    expect(result).toEqual({ on: true, card: 'updated' });

    const { rows } = await owner.query<{ status: string }>(
      `select status::text from subscription_payment where id = $1`,
      [inserted[0]!.id],
    );
    expect(rows[0]!.status).toBe('CANCELLED');
    const cancels = mp.callsTo('cancelPayment').slice(cancelsBefore);
    expect(cancels.map((c) => c.args[0])).toEqual([providerPaymentId]);
    expect(
      (await auditOf(h.tenantId, 'subscription.pix_cancelled')).map((a) => a.metadata),
    ).toEqual([{ reason: 'founder_changed' }]);
    expect(await cardRow(h.cardId)).toMatchObject({ card_amount: 9950, card_amount_pending: null });
  });

  it('fundador com falha do MP: o desconto fica, o valor pendente fica e audita o motivo', async () => {
    const h = await hotelWithCard('cartao-fundador-falha');
    mp.failNext('UNAVAILABLE');
    const result = await setFounderDiscount(
      adminHeaders,
      { tenantId: h.tenantId, on: true },
      { platform },
    );
    expect(result).toMatchObject({ on: true, card: 'pending' });

    const { rows } = await owner.query<{ founder_discount: boolean }>(
      `select founder_discount from subscription where tenant_id = $1`,
      [h.tenantId],
    );
    expect(rows[0]!.founder_discount).toBe(true);
    expect(await cardRow(h.cardId)).toMatchObject({
      card_amount: 19900,
      card_amount_pending: 9950,
    });
    expect(mp.preapprovals.get(h.preapprovalId)?.amountCents).toBe(19900);

    const pending = await auditOf(h.tenantId, 'subscription.card_amount_pending');
    expect(pending).toHaveLength(1);
    expect(pending[0]!.metadata).toMatchObject({ reason: 'UNAVAILABLE' });
    expect(await auditOf(h.tenantId, 'subscription.card_amount_changed')).toHaveLength(0);

    const list = await listSubscriptionsOverview(adminHeaders);
    expect(list.find((r) => r.tenantId === h.tenantId)).toMatchObject({
      cardStatus: 'AUTHORIZED',
      cardAmount: 19900,
      cardAmountPending: 9950,
    });
  });

  it('a lista mostra o cartão do hotel que tem e null no outro', async () => {
    const withCard = await hotelWithCard('cartao-lista');
    const without = await hotel('cartao-lista-sem');
    const list = await listSubscriptionsOverview(adminHeaders);
    expect(list.find((r) => r.tenantId === withCard.tenantId)).toMatchObject({
      cardStatus: 'AUTHORIZED',
      cardAmount: 19900,
      cardAmountPending: null,
    });
    expect(list.find((r) => r.tenantId === without.tenantId)).toMatchObject({
      cardStatus: null,
      cardAmount: null,
      cardAmountPending: null,
    });

    // A página renderiza com o cartão na lista.
    requestHeaders = adminHeaders;
    expect(await digestOf(() => AdminSubscriptionsPage())).toBe('não lançou');
  });
});
