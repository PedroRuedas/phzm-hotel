import { randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Antes do primeiro `sealSecret`: o documento da cobrança é cifrado com esta chave.
process.env.PAYMENTS_ENCRYPTION_KEY = randomBytes(32).toString('base64');

let requestHeaders = new Headers();
vi.mock('next/headers', () => ({ headers: async () => requestHeaders }));

import {
  cancelCardSubscriptionAction,
  changeCardPlanAction,
  createSubscriptionChargeAction,
  getSubscriptionChargeStatusAction,
  saveBillingDocumentAction,
  startCardSubscriptionAction,
  syncCardSubscriptionAction,
} from '@/app/(app)/[tenantSlug]/assinatura/actions';
import { setPlatformMpForTests, type PlatformMp } from '@/modules/billing/platform-mp';
import { paymentStatusLabel } from '@/modules/billing/status-text';
import { addCalendarMonths } from '@/modules/billing/subscription-sync';
import { getSubscriptionView } from '@/modules/billing/subscription-view';
import { FakeMp } from '@/modules/payments/mp/fake-client';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { ForbiddenError } from '@/server/auth/errors';
import type { Role } from '@/server/auth/permissions';
import { db } from '@/server/db/client';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner, createRoomTypeAsOwner, deleteTenantAsOwner } from '../setup/factories';

const PASSWORD = 'senha-super-segura';
const CNPJ = '11.222.333/0001-81';
const CNPJ_DIGITS = '11222333000181';
const NO_BILLING = 'Só o dono do hotel pode gerenciar a assinatura.';

let owner: pg.Client;
let mp: FakeMp;
let platform: PlatformMp;
const tenantIds: string[] = [];

interface Hotel {
  tenantId: string;
  slug: string;
  ownerHeaders: Headers;
  headersOf(role: Role): Promise<Headers>;
}

async function hotel(tag: string): Promise<Hotel> {
  const suffix = `subact-${tag}-${randomUUID().slice(0, 6)}`;
  const email = `${suffix}@example.com`;
  const slug = `hotel-${suffix}`;
  const reg = await registerHotel({
    acceptTerms: true,
    ownerName: 'Maria Souza Lima',
    email,
    password: PASSWORD,
    hotelName: `Hotel ${suffix}`,
    slug,
  });
  tenantIds.push(reg.tenantId);
  const ownerHeaders = await signInHeaders(email, PASSWORD);
  async function headersOf(role: Role): Promise<Headers> {
    const memberEmail = `${role}-${suffix}@example.com`;
    const res = await getAuth().api.signUpEmail({
      body: { name: 'Membro da equipe', email: memberEmail, password: PASSWORD },
    });
    await owner.query(
      `insert into member (id, organization_id, user_id, role, created_at)
       values (gen_random_uuid(), $1, $2, $3, now())`,
      [reg.tenantId, res.user.id, role],
    );
    return signInHeaders(memberEmail, PASSWORD);
  }
  return { tenantId: reg.tenantId, slug, ownerHeaders, headersOf };
}

function documentForm(document: string): FormData {
  const form = new FormData();
  form.set('document', document);
  return form;
}

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

beforeEach(() => {
  mp = new FakeMp({ idBase: 1_000_000_000 + Math.floor(Math.random() * 1_000_000_000) });
  platform = { client: mp, accessToken: 'AT-PLATAFORMA' };
  setPlatformMpForTests(platform);
});

afterAll(async () => {
  setPlatformMpForTests(undefined);
  for (const id of tenantIds) await deleteTenantAsOwner(owner, id);
  await owner.query(
    `delete from "user" where email like 'owner-subact-%' or email like '%-subact-%'`,
  );
  await owner.end();
  await db.$disconnect();
});

describe('actions da assinatura', () => {
  it('Gerente e Recepção são recusados ao gerar o Pix e ao salvar o documento', async () => {
    const h = await hotel('roles');
    for (const role of ['manager', 'front_desk'] as const) {
      requestHeaders = await h.headersOf(role);
      expect(
        await createSubscriptionChargeAction(h.slug, { plan: 'POUSADA', billingCycle: 'MONTHLY' }),
      ).toMatchObject({ ok: false, error: NO_BILLING });
      expect(await saveBillingDocumentAction(h.slug, null, documentForm(CNPJ))).toMatchObject({
        ok: false,
        error: NO_BILLING,
      });
    }
    const { rows } = await owner.query(`select 1 from subscription_payment where tenant_id = $1`, [
      h.tenantId,
    ]);
    expect(rows).toHaveLength(0);
  });

  it('sem documento a cobrança é recusada com a mensagem de pedir o documento', async () => {
    const h = await hotel('nodoc');
    requestHeaders = h.ownerHeaders;
    const result = await createSubscriptionChargeAction(h.slug, {
      plan: 'POUSADA',
      billingCycle: 'MONTHLY',
    });
    expect(result).toMatchObject({ ok: false });
    expect((result as { error: string }).error).toContain('CPF ou CNPJ');
  });

  it('informa que falta o usuário responsável se ele sumir após a autorização', async () => {
    const h = await hotel('owner-missing');
    requestHeaders = h.ownerHeaders;
    const user = vi.spyOn(db.user, 'findUnique').mockResolvedValueOnce(null);
    try {
      expect(
        await createSubscriptionChargeAction(h.slug, { plan: 'POUSADA', billingCycle: 'MONTHLY' }),
      ).toMatchObject({
        ok: false,
        error: 'Não encontramos o usuário responsável pela cobrança. Entre novamente na sua conta.',
      });
    } finally {
      user.mockRestore();
    }
    expect(mp.callsTo('createPix')).toHaveLength(0);
  });

  it('documento inválido é recusado; o válido é salvo sem devolver os números', async () => {
    const h = await hotel('doc');
    requestHeaders = h.ownerHeaders;
    expect(await saveBillingDocumentAction(h.slug, null, documentForm('123'))).toMatchObject({
      ok: false,
    });
    const saved = await saveBillingDocumentAction(h.slug, null, documentForm(CNPJ));
    expect(saved).toMatchObject({ ok: true });
    expect(JSON.stringify(saved)).not.toContain(CNPJ_DIGITS);
    const view = await getSubscriptionView(h.ownerHeaders, h.slug);
    expect(view).toMatchObject({ canManage: true, hasDocument: true, documentType: 'CNPJ' });
    expect(JSON.stringify(view)).not.toContain(CNPJ_DIGITS);
    const audit = await owner.query(
      `select metadata::text as m from audit_log where tenant_id = $1`,
      [h.tenantId],
    );
    expect(JSON.stringify(audit.rows)).not.toContain(CNPJ_DIGITS);
  });

  it('Dono com documento recebe o QR e o copia e cola; o status aprovado ativa o hotel', async () => {
    const h = await hotel('pay');
    requestHeaders = h.ownerHeaders;
    await saveBillingDocumentAction(h.slug, null, documentForm(CNPJ));
    const created = await createSubscriptionChargeAction(h.slug, {
      plan: 'POUSADA',
      billingCycle: 'MONTHLY',
    });
    expect(created).toMatchObject({
      ok: true,
      charge: { amount: 19900, status: 'PENDING' },
    });
    if (!created.ok) throw new Error('esperava ok');
    expect(created.charge.qrCode).toBeTruthy();
    expect(created.charge.qrCodeBase64).toBeTruthy();

    // Enquanto o MP não aprovou, continua PENDING.
    expect(await getSubscriptionChargeStatusAction(h.slug, created.charge.id)).toMatchObject({
      ok: true,
      status: 'PENDING',
    });

    const { rows } = await owner.query<{ provider_payment_id: string }>(
      `select provider_payment_id from subscription_payment where id = $1`,
      [created.charge.id],
    );
    mp.approve(rows[0]!.provider_payment_id);
    expect(await getSubscriptionChargeStatusAction(h.slug, created.charge.id)).toMatchObject({
      ok: true,
      status: 'APPROVED',
    });
    const tenant = await owner.query(`select status::text from tenant where id = $1`, [h.tenantId]);
    expect(tenant.rows[0]).toMatchObject({ status: 'ACTIVE' });

    const view = await getSubscriptionView(h.ownerHeaders, h.slug);
    expect(view.pending).toBeNull();
    expect(view.history).toHaveLength(1);
    expect(view.history[0]).toMatchObject({ status: 'APPROVED', amount: 19900 });
  });

  it('o status de uma cobrança de outro hotel é recusado', async () => {
    const a = await hotel('iso-a');
    const b = await hotel('iso-b');
    requestHeaders = a.ownerHeaders;
    await saveBillingDocumentAction(a.slug, null, documentForm(CNPJ));
    const created = await createSubscriptionChargeAction(a.slug, {
      plan: 'ESSENCIAL',
      billingCycle: 'YEARLY',
    });
    if (!created.ok) throw new Error('esperava ok');
    requestHeaders = b.ownerHeaders;
    expect(await getSubscriptionChargeStatusAction(b.slug, created.charge.id)).toMatchObject({
      ok: false,
    });
  });
});

describe('visão da página Assinatura', () => {
  it('Limpeza é recusada (a página vira 403)', async () => {
    const h = await hotel('hk');
    await expect(getSubscriptionView(await h.headersOf('housekeeping'), h.slug)).rejects.toThrow(
      ForbiddenError,
    );
  });

  it('Limpeza recebe ForbiddenError também quando o hotel está SUSPENDED', async () => {
    const h = await hotel('hk-suspended');
    const headers = await h.headersOf('housekeeping');
    await owner.query("update tenant set status = 'SUSPENDED' where id = $1", [h.tenantId]);
    await expect(getSubscriptionView(headers, h.slug)).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('Gerente e Recepção veem só o status, sem planos, histórico nem cobrança', async () => {
    const h = await hotel('ro');
    for (const role of ['manager', 'front_desk'] as const) {
      const view = await getSubscriptionView(await h.headersOf(role), h.slug);
      expect(view.canManage).toBe(false);
      expect(view.statusText).toMatch(/^Em teste até \d{2}\/\d{2}$/);
      expect(view.plans).toBeNull();
      expect(view.history).toEqual([]);
      expect(view.pending).toBeNull();
    }
  });

  it('Dono vê os planos com o recomendado pelo número de quartos ativos', async () => {
    const h = await hotel('rec');
    const type = await createRoomTypeAsOwner(owner, h.tenantId);
    for (let i = 0; i < 12; i++) {
      await createRoomAsOwner(owner, h.tenantId, type.id, { name: `Q${i + 1}` });
    }
    const view = await getSubscriptionView(h.ownerHeaders, h.slug);
    expect(view.activeRooms).toBe(12);
    expect(view.recommendedPlan).toBe('POUSADA');
    expect(view.plans?.map((p) => p.key)).toEqual(['ESSENCIAL', 'POUSADA', 'HOTEL']);
    expect(view.plans?.find((p) => p.key === 'POUSADA')).toMatchObject({
      rooms: 25,
      monthly: 19900,
      yearly: 199000,
    });
    expect(view.mode).toBe('automatic');
  });

  it('preço de fundador aparece com 50% de desconto', async () => {
    const h = await hotel('fund');
    await owner.query(
      `insert into subscription (tenant_id, founder_discount, updated_at) values ($1, true, now())
       on conflict (tenant_id) do update set founder_discount = true`,
      [h.tenantId],
    );
    const view = await getSubscriptionView(h.ownerHeaders, h.slug);
    expect(view.founderDiscount).toBe(true);
    expect(view.plans?.find((p) => p.key === 'ESSENCIAL')).toMatchObject({
      monthly: 4950,
      yearly: 49500,
    });
  });

  it('sem MP da plataforma o modo é manual, com a chave Pix e o contato do ambiente', async () => {
    const h = await hotel('manual');
    setPlatformMpForTests(null);
    vi.stubEnv('PLATFORM_PIX_KEY', 'pix@phzm.example');
    vi.stubEnv('PLATFORM_CONTACT', 'contato@phzm.example');
    try {
      const view = await getSubscriptionView(h.ownerHeaders, h.slug);
      expect(view.mode).toBe('manual');
      expect(view.manual).toEqual({ pixKey: 'pix@phzm.example', contact: 'contato@phzm.example' });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

// ---------------------------------------------------------------------------
// Cartão recorrente (Fase 6B, Tarefa 17)
// ---------------------------------------------------------------------------

const DAY = 24 * 60 * 60 * 1000;
const CARD_MONTHLY = { plan: 'POUSADA', cycle: 'MONTHLY', payerEmail: 'dono@mp.com' } as const;

/** Cria o preapproval no fake (para o cancelamento achar) e a linha vigente no banco. */
async function insertCard(
  tenantId: string,
  status: 'PENDING' | 'AUTHORIZED' | 'PAUSED',
  startDate = new Date(Date.now() + 10 * DAY),
): Promise<{ id: string; preapprovalId: string }> {
  const remote = await mp.createPreapproval(platform.accessToken, {
    reason: 'Phzm Hotel – plano Pousada mensal',
    externalReference: `sub:${tenantId}`,
    payerEmail: 'dono@mp.com',
    frequency: 1,
    amountCents: 19900,
    startDate,
    backUrl: 'http://localhost:3000/x/assinatura?cartao=retorno',
  });
  if (status !== 'PENDING') mp.fakeAuthorizePreapproval(remote.id);
  await owner.query(
    `insert into subscription (tenant_id, updated_at) values ($1, now())
     on conflict (tenant_id) do nothing`,
    [tenantId],
  );
  const { rows } = await owner.query<{ id: string }>(
    `insert into card_preapproval
       (id, tenant_id, preapproval_id, status, card_plan, card_cycle, card_amount, start_date,
        init_point, created_at, authorized_at)
     values (gen_random_uuid(), $1, $2, $3::card_subscription_status, 'POUSADA', 'MONTHLY', 19900,
             $4, $5, now(), $6)
     returning id`,
    [
      tenantId,
      remote.id,
      status,
      startDate,
      status === 'PENDING' ? remote.initPoint : null,
      status === 'PENDING' ? null : new Date(),
    ],
  );
  await owner.query(`update subscription set card_preapproval_id = $2 where tenant_id = $1`, [
    tenantId,
    rows[0]!.id,
  ]);
  return { id: rows[0]!.id, preapprovalId: remote.id };
}

async function setTenantStatus(
  tenantId: string,
  status: 'ACTIVE' | 'PAST_DUE',
  periodEnd: Date,
): Promise<void> {
  await owner.query(`update tenant set status = $2::tenant_status where id = $1`, [
    tenantId,
    status,
  ]);
  await owner.query(
    `insert into subscription (tenant_id, current_period_end, updated_at) values ($1, $2, now())
     on conflict (tenant_id) do update set current_period_end = $2`,
    [tenantId, periodEnd],
  );
}

describe('cartão na página Assinatura', () => {
  beforeEach(() => {
    process.env.MP_PLATFORM_CARD_ENABLED = '1';
  });
  afterEach(() => {
    delete process.env.MP_PLATFORM_CARD_ENABLED;
  });

  it('Dono com PENDING vê o init_point; Gerente vê o estado sem link; Recepção não vê', async () => {
    const h = await hotel('card-roles');
    requestHeaders = h.ownerHeaders;
    await saveBillingDocumentAction(h.slug, null, documentForm(CNPJ));
    const started = await startCardSubscriptionAction(h.slug, CARD_MONTHLY);
    expect(started).toMatchObject({ ok: true });
    if (!started.ok) throw new Error('esperava ok');
    expect(started.initPoint).toContain('cartao=retorno');

    const ownerView = await getSubscriptionView(h.ownerHeaders, h.slug);
    expect(ownerView.card).toMatchObject({
      available: true,
      status: 'PENDING',
      amount: 19900,
      cycle: 'MONTHLY',
      plan: 'POUSADA',
      initPoint: started.initPoint,
      canManage: true,
    });
    expect(ownerView.card?.nextChargeAt).toEqual(expect.any(String));
    expect(ownerView.loginEmail).toMatch(/@example\.com$/);

    const managerView = await getSubscriptionView(await h.headersOf('manager'), h.slug);
    expect(managerView.card).toMatchObject({
      status: 'PENDING',
      amount: 19900,
      initPoint: null,
      canManage: false,
    });
    expect(managerView.loginEmail).toBeNull();

    const frontView = await getSubscriptionView(await h.headersOf('front_desk'), h.slug);
    expect(frontView.card).toBeNull();
  });

  it('flag desligada: sem cartão não há ativação; com AUTHORIZED o bloco fica e o cancelamento funciona', async () => {
    delete process.env.MP_PLATFORM_CARD_ENABLED;
    const none = await hotel('card-off-none');
    const noneView = await getSubscriptionView(none.ownerHeaders, none.slug);
    expect(noneView.card).toMatchObject({ available: false, status: null, initPoint: null });

    const h = await hotel('card-off-auth');
    const card = await insertCard(h.tenantId, 'AUTHORIZED');
    const view = await getSubscriptionView(h.ownerHeaders, h.slug);
    expect(view.card).toMatchObject({ available: false, status: 'AUTHORIZED', canManage: true });

    requestHeaders = h.ownerHeaders;
    expect(await cancelCardSubscriptionAction(h.slug)).toMatchObject({ ok: true });
    const { rows } = await owner.query<{ status: string }>(
      `select status::text from card_preapproval where id = $1`,
      [card.id],
    );
    expect(rows[0]!.status).toBe('CANCELLED');
    expect(mp.preapprovals.get(card.preapprovalId)?.status).toBe('cancelled');
  });

  it('AUTHORIZED em dia esconde o Pix; em atraso o Pix volta com o aviso de pagar duas vezes', async () => {
    const h = await hotel('card-pix');
    const start = new Date(Date.now() + 5 * DAY);
    await insertCard(h.tenantId, 'AUTHORIZED', start);

    await setTenantStatus(h.tenantId, 'ACTIVE', new Date(Date.now() + 8 * DAY));
    const active = await getSubscriptionView(h.ownerHeaders, h.slug);
    expect(active).toMatchObject({ pixHidden: true, pixCardWarning: false });
    // Antes da primeira cobrança, a próxima é o start_date gravado.
    expect(active.card?.nextChargeAt).toBe(start.toISOString());

    await setTenantStatus(h.tenantId, 'PAST_DUE', new Date(Date.now() - 2 * DAY));
    const late = await getSubscriptionView(h.ownerHeaders, h.slug);
    expect(late).toMatchObject({ pixHidden: false, pixCardWarning: true });

    const plain = await hotel('card-pix-none');
    expect(await getSubscriptionView(plain.ownerHeaders, plain.slug)).toMatchObject({
      pixHidden: false,
      pixCardWarning: false,
    });
  });

  it('Gerar Pix com cartão AUTHORIZED e hotel em dia é recusado no servidor (aba velha)', async () => {
    const h = await hotel('card-pix-server');
    requestHeaders = h.ownerHeaders;
    expect(await saveBillingDocumentAction(h.slug, null, documentForm(CNPJ))).toMatchObject({
      ok: true,
    });
    await insertCard(h.tenantId, 'AUTHORIZED');

    // TRIAL: o botão está escondido, mas uma aba velha ainda chama a action.
    expect(
      await createSubscriptionChargeAction(h.slug, { plan: 'POUSADA', billingCycle: 'MONTHLY' }),
    ).toEqual({
      ok: false,
      at: expect.any(Number),
      error:
        'A cobrança automática no cartão já está ativa: não é preciso gerar Pix. Para pagar por Pix, cancele antes a cobrança no cartão.',
    });
    await setTenantStatus(h.tenantId, 'ACTIVE', new Date(Date.now() + 8 * DAY));
    expect(
      await createSubscriptionChargeAction(h.slug, { plan: 'POUSADA', billingCycle: 'MONTHLY' }),
    ).toMatchObject({ ok: false });
    expect(mp.callsTo('createPix')).toHaveLength(0);
    const { rows } = await owner.query(`select 1 from subscription_payment where tenant_id = $1`, [
      h.tenantId,
    ]);
    expect(rows).toHaveLength(0);

    // Em atraso o Pix volta (com o aviso de não pagar duas vezes).
    await setTenantStatus(h.tenantId, 'PAST_DUE', new Date(Date.now() - 2 * DAY));
    expect(
      await createSubscriptionChargeAction(h.slug, { plan: 'POUSADA', billingCycle: 'MONTHLY' }),
    ).toMatchObject({ ok: true });
  });

  it('depois de uma cobrança no cartão, a próxima é a recorrência seguinte, não o fim do período − 3 dias', async () => {
    // Caso (c): o Pix deixou o vencimento bem à frente (fim do período daqui a 40 dias), mas o MP
    // cobra de novo 1 mês depois da última cobrança (a recorrência do start_date). Antes o painel
    // mostrava o fim − 3 dias (daqui a 37 dias), quase 10 dias depois da cobrança real.
    const h = await hotel('card-next');
    const start = new Date(Date.now() - 2 * DAY);
    await insertCard(h.tenantId, 'AUTHORIZED', start);
    const periodEnd = new Date(Date.now() + 40 * DAY);
    await owner.query(
      `insert into subscription_payment
         (id, tenant_id, plan, billing_cycle, amount, method, status, provider_payment_id,
          provider_authorized_payment_id, period_start, period_end, approved_at, created_at)
       values (gen_random_uuid(), $1, 'POUSADA', 'MONTHLY', 19900, 'CARD_MP', 'APPROVED', $2, $3,
               now(), $4, $5, now() + interval '1 second')`,
      [h.tenantId, `pay-${randomUUID()}`, `ap-${randomUUID()}`, periodEnd, start],
    );
    const view = await getSubscriptionView(h.ownerHeaders, h.slug);
    const expected = addCalendarMonths(start, 1, view.timezone);
    expect(view.card?.nextChargeAt).toBe(expected.toISOString());
    expect(view.card?.nextChargeAt).not.toBe(new Date(periodEnd.getTime() - 3 * DAY).toISOString());
  });

  /** Uma cobrança do cartão aprovada em `approvedAt`, mais nova que a linha do cartão. */
  async function insertCardCharge(tenantId: string, approvedAt: Date, cycle = 'MONTHLY') {
    await owner.query(
      `insert into subscription_payment
         (id, tenant_id, plan, billing_cycle, amount, method, status, provider_payment_id,
          provider_authorized_payment_id, period_start, period_end, approved_at, created_at)
       values (gen_random_uuid(), $1, 'POUSADA', $4::billing_cycle, 19900, 'CARD_MP', 'APPROVED',
               $2, $3, now(), now() + interval '5 days', $5, now() + interval '1 second')`,
      [tenantId, `pay-${randomUUID()}`, `ap-${randomUUID()}`, cycle, approvedAt],
    );
  }

  it.each([
    ['mensal', 'MONTHLY', 40],
    ['anual', 'YEARLY', 400],
  ] as const)(
    'cobrança %s recusada (a recorrência passou sem aprovação) → "em nova tentativa", sem data',
    async (_label, cycle, daysAgo) => {
      const h = await hotel(`card-retry-${cycle.toLowerCase()}`);
      const start = new Date(Date.now() - daysAgo * DAY);
      const card = await insertCard(h.tenantId, 'AUTHORIZED', start);
      await owner.query(
        `update card_preapproval set card_cycle = $2::billing_cycle where id = $1`,
        [card.id, cycle],
      );
      // A primeira cobrança (no start_date) passou; a seguinte (start + 1 ciclo) já passou sem
      // aprovação. Antes o painel pulava para o ciclo seguinte.
      await insertCardCharge(h.tenantId, start, cycle);
      const view = await getSubscriptionView(h.ownerHeaders, h.slug);
      expect(view.card).toMatchObject({ nextChargeAt: null, nextChargeRetrying: true });
    },
  );

  it('next_payment_date do MP de hoje em diante vence a recorrência calculada', async () => {
    const h = await hotel('card-mpnext');
    const start = new Date(Date.now() - 40 * DAY);
    const card = await insertCard(h.tenantId, 'AUTHORIZED', start);
    await insertCardCharge(h.tenantId, start);
    const mpNext = new Date(Date.now() + 3 * DAY);
    await owner.query(`update card_preapproval set next_payment_at = $2 where id = $1`, [
      card.id,
      mpNext,
    ]);
    const view = await getSubscriptionView(h.ownerHeaders, h.slug);
    expect(view.card).toMatchObject({
      nextChargeAt: mpNext.toISOString(),
      nextChargeRetrying: false,
    });
  });

  it('Gerente é recusado nas 4 actions do cartão e nada muda', async () => {
    const h = await hotel('card-deny');
    const card = await insertCard(h.tenantId, 'AUTHORIZED');
    requestHeaders = await h.headersOf('manager');
    expect(await startCardSubscriptionAction(h.slug, CARD_MONTHLY)).toMatchObject({
      ok: false,
      error: NO_BILLING,
    });
    expect(await cancelCardSubscriptionAction(h.slug)).toMatchObject({
      ok: false,
      error: NO_BILLING,
    });
    expect(await changeCardPlanAction(h.slug, { plan: 'HOTEL' })).toMatchObject({
      ok: false,
      error: NO_BILLING,
    });
    expect(await syncCardSubscriptionAction(h.slug)).toMatchObject({
      ok: false,
      error: NO_BILLING,
    });
    const { rows } = await owner.query<{ status: string; card_plan: string }>(
      `select status::text, card_plan::text from card_preapproval where tenant_id = $1`,
      [h.tenantId],
    );
    expect(rows).toEqual([{ status: 'AUTHORIZED', card_plan: 'POUSADA' }]);
    expect(mp.calls.filter((c) => c.method === 'updatePreapproval')).toHaveLength(0);
    expect(card.id).toBeTruthy();
  });

  it('na volta do Mercado Pago o sync grava AUTHORIZED; depois o Dono troca o plano', async () => {
    const h = await hotel('card-sync');
    requestHeaders = h.ownerHeaders;
    await saveBillingDocumentAction(h.slug, null, documentForm(CNPJ));
    const started = await startCardSubscriptionAction(h.slug, CARD_MONTHLY);
    if (!started.ok) throw new Error(started.error);
    const { rows } = await owner.query<{ preapproval_id: string }>(
      `select preapproval_id from card_preapproval where tenant_id = $1`,
      [h.tenantId],
    );
    mp.fakeAuthorizePreapproval(rows[0]!.preapproval_id);
    expect(await syncCardSubscriptionAction(h.slug)).toMatchObject({
      ok: true,
      status: 'AUTHORIZED',
    });
    expect((await getSubscriptionView(h.ownerHeaders, h.slug)).card).toMatchObject({
      status: 'AUTHORIZED',
      initPoint: null,
    });

    expect(await changeCardPlanAction(h.slug, { plan: 'HOTEL' })).toMatchObject({ ok: true });
    expect((await getSubscriptionView(h.ownerHeaders, h.slug)).card).toMatchObject({
      plan: 'HOTEL',
    });
    // Ativar de novo com o cartão autorizado é recusado com a mensagem.
    expect(await startCardSubscriptionAction(h.slug, CARD_MONTHLY)).toMatchObject({
      ok: false,
      error: 'A cobrança automática no cartão já está ativa.',
    });
  });

  it('sem cartão, o sync da volta devolve status nulo; e-mail inválido é recusado com a dica', async () => {
    const h = await hotel('card-nosync');
    requestHeaders = h.ownerHeaders;
    expect(await syncCardSubscriptionAction(h.slug)).toMatchObject({ ok: true, status: null });
    await saveBillingDocumentAction(h.slug, null, documentForm(CNPJ));
    const bad = await startCardSubscriptionAction(h.slug, { ...CARD_MONTHLY, payerEmail: 'x' });
    expect(bad).toMatchObject({ ok: false });
    expect((bad as { error: string }).error).toContain('e-mail');
  });

  it('o histórico mostra a cobrança do cartão estornada como "Estornado"', async () => {
    const h = await hotel('card-hist');
    await owner.query(
      `insert into subscription_payment
         (id, tenant_id, plan, billing_cycle, amount, method, status, provider_payment_id,
          provider_authorized_payment_id, period_start, period_end, approved_at, reversed_at,
          reversal_status)
       values (gen_random_uuid(), $1, 'POUSADA', 'MONTHLY', 19900, 'CARD_MP', 'APPROVED', $2, $3,
               now(), now() + interval '30 days', now(), now(), 'refunded')`,
      [h.tenantId, `pay-${randomUUID()}`, `ap-${randomUUID()}`],
    );
    const view = await getSubscriptionView(h.ownerHeaders, h.slug);
    expect(view.history).toHaveLength(1);
    expect(view.history[0]).toMatchObject({ method: 'CARD_MP', reversalStatus: 'refunded' });
    expect(paymentStatusLabel(view.history[0]!)).toBe('Estornado');
  });
});
