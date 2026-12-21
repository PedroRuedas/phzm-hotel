import { randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Antes do primeiro `sealSecret`: o documento de cobrança é cifrado com esta chave.
process.env.PAYMENTS_ENCRYPTION_KEY = randomBytes(32).toString('base64');

let requestHeaders = new Headers();
vi.mock('next/headers', () => ({ headers: async () => requestHeaders }));
const revalidated: string[] = [];
vi.mock('next/cache', () => ({ revalidatePath: (path: string) => revalidated.push(path) }));

import { extendTrialAction, setFounderDiscountAction } from '@/app/admin/assinaturas/actions';
import AdminSubscriptionsPage from '@/app/admin/assinaturas/page';
import {
  confirmManualPayment,
  extendTrial,
  listSubscriptionsOverview,
  requirePlatformAdmin,
  setFounderDiscount,
} from '@/modules/billing/platform-admin';
import type { PlatformMp } from '@/modules/billing/platform-mp';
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

    await setFounderDiscount(adminHeaders, { tenantId: h.tenantId, on: false });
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
