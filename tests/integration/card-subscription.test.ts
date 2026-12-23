import { randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// Antes do primeiro `sealSecret`: o documento é cifrado com esta chave.
process.env.PAYMENTS_ENCRYPTION_KEY = randomBytes(32).toString('base64');

import {
  CardAlreadyActiveError,
  CardPlanChangeError,
  CardSubscriptionUnavailableError,
  cancelCardSubscription,
  cancelCardSubscriptionCore,
  changeCardPlan,
  startCardSubscription,
} from '@/modules/billing/card-subscription';
import { RoomLimitError } from '@/modules/billing/gates';
import { FAKE_PLATFORM_TOKEN, cardAvailable, type PlatformMp } from '@/modules/billing/platform-mp';
import {
  BillingDocumentMissingError,
  createSubscriptionCharge,
  saveBillingDocument,
} from '@/modules/billing/subscription';
import { FakeMp } from '@/modules/payments/mp/fake-client';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { ForbiddenError } from '@/server/auth/errors';
import { db } from '@/server/db/client';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner, createRoomTypeAsOwner } from '../setup/factories';

const PASSWORD = 'senha-super-segura';
const NOW = new Date('2034-05-10T15:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const CNPJ = '11.222.333/0001-81';
const APP_URL = 'https://phzm.example.com';

let owner: pg.Client;
let mp: FakeMp;
let platform: PlatformMp;

interface Hotel {
  tenantId: string;
  slug: string;
  headers: Headers;
  email: string;
  userId: string;
}

async function hotel(tag: string, opts: { document?: boolean } = {}): Promise<Hotel> {
  const suffix = `card-${tag}-${randomUUID().slice(0, 6)}`;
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
  // O teste termina 20 dias depois de NOW: o cartão começa 3 dias antes (NOW + 17 dias).
  await owner.query(`update tenant set trial_ends_at = $2 where id = $1`, [
    reg.tenantId,
    new Date(NOW.getTime() + 20 * DAY),
  ]);
  const headers = await signInHeaders(email, PASSWORD);
  if (opts.document ?? true) await saveBillingDocument(headers, slug, { document: CNPJ });
  const { rows } = await owner.query<{ id: string }>(`select id from "user" where email = $1`, [
    email,
  ]);
  return { tenantId: reg.tenantId, slug, headers, email, userId: rows[0]!.id };
}

const deps = (now = NOW) => ({ now: () => now, platform, appUrl: APP_URL });

const POUSADA_MENSAL = { plan: 'POUSADA', cycle: 'MONTHLY', payerEmail: 'dono@mp.com' } as const;

async function cardRows(tenantId: string) {
  const { rows } = await owner.query<{
    id: string;
    preapproval_id: string;
    status: string;
    card_plan: string;
    card_cycle: string;
    card_amount: number;
    card_amount_pending: number | null;
    start_date: Date;
    init_point: string | null;
    cancelled_at: Date | null;
  }>(
    `select id, preapproval_id, status::text, card_plan::text, card_cycle::text, card_amount,
            card_amount_pending, start_date, init_point, cancelled_at
       from card_preapproval where tenant_id = $1 order by created_at, id`,
    [tenantId],
  );
  return rows;
}

async function subscriptionOf(tenantId: string) {
  const { rows } = await owner.query<{
    plan: string;
    current_period_end: Date | null;
    card_preapproval_id: string | null;
  }>(
    `select plan::text, current_period_end, card_preapproval_id::text
       from subscription where tenant_id = $1`,
    [tenantId],
  );
  return rows[0]!;
}

/** Marca o preapproval como autorizado no fake e no banco (o sync é da Tarefa 15). */
async function authorize(preapprovalId: string): Promise<void> {
  mp.fakeAuthorizePreapproval(preapprovalId);
  await owner.query(
    `update card_preapproval set status = 'AUTHORIZED', authorized_at = now(), init_point = null
      where preapproval_id = $1`,
    [preapprovalId],
  );
}

async function auditActions(tenantId: string): Promise<string[]> {
  const { rows } = await owner.query<{ action: string }>(
    `select action from audit_log where tenant_id = $1 order by created_at, id`,
    [tenantId],
  );
  return rows.map((r) => r.action);
}

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

beforeEach(() => {
  process.env.MP_PLATFORM_CARD_ENABLED = '1';
  mp = new FakeMp({ idBase: 2_000_000_000 + Math.floor(Math.random() * 1_000_000_000) });
  platform = { client: mp, accessToken: FAKE_PLATFORM_TOKEN };
});

afterEach(() => {
  delete process.env.MP_PLATFORM_CARD_ENABLED;
});

afterAll(async () => {
  await owner.end();
  await db.$disconnect();
});

describe('cardAvailable', () => {
  it('exige a flag e a conta da plataforma', () => {
    const saved = { fake: process.env.MP_FAKE, token: process.env.MP_PLATFORM_ACCESS_TOKEN };
    try {
      delete process.env.MP_FAKE;
      process.env.MP_PLATFORM_ACCESS_TOKEN = 'AT-PLATAFORMA-REAL';
      expect(cardAvailable()).toBe(true);
      process.env.MP_PLATFORM_CARD_ENABLED = '0';
      expect(cardAvailable()).toBe(false);
      process.env.MP_PLATFORM_CARD_ENABLED = '1';
      delete process.env.MP_PLATFORM_ACCESS_TOKEN;
      expect(cardAvailable()).toBe(false);
    } finally {
      if (saved.fake === undefined) delete process.env.MP_FAKE;
      else process.env.MP_FAKE = saved.fake;
      if (saved.token === undefined) delete process.env.MP_PLATFORM_ACCESS_TOKEN;
      else process.env.MP_PLATFORM_ACCESS_TOKEN = saved.token;
    }
  });
});

describe('startCardSubscription', () => {
  it('cria o PENDING com init_point, aponta a assinatura e usa só o token da plataforma', async () => {
    const h = await hotel('start');
    const { initPoint } = await startCardSubscription(h.headers, h.slug, POUSADA_MENSAL, deps());

    expect(initPoint).toBe(`${APP_URL}/${h.slug}/assinatura?cartao=retorno`);
    const rows = await cardRows(h.tenantId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: 'PENDING',
      card_plan: 'POUSADA',
      card_cycle: 'MONTHLY',
      card_amount: 19900,
      card_amount_pending: null,
      init_point: initPoint,
    });
    expect(rows[0]!.start_date).toEqual(new Date(NOW.getTime() + 17 * DAY));
    expect((await subscriptionOf(h.tenantId)).card_preapproval_id).toBe(rows[0]!.id);

    const creates = mp.callsTo('createPreapproval');
    expect(creates).toHaveLength(1);
    expect(creates[0]!.args[0]).toMatchObject({
      reason: 'Phzm Hotel – plano Pousada mensal',
      externalReference: `sub:${h.tenantId}`,
      payerEmail: 'dono@mp.com',
      frequency: 1,
      amountCents: 19900,
      startDate: new Date(NOW.getTime() + 17 * DAY),
      backUrl: `${APP_URL}/${h.slug}/assinatura?cartao=retorno`,
      notificationUrl: `${APP_URL}/api/webhooks/mercadopago/plataforma`,
    });
    // Nenhuma chamada com o token OAuth de um hotel: só o da plataforma.
    expect(mp.calls.every((c) => c.accessToken === FAKE_PLATFORM_TOKEN)).toBe(true);
    expect(await auditActions(h.tenantId)).toContain('subscription.card_started');
  });

  it('anual vai com frequência 12 e o valor de 10 mensalidades', async () => {
    const h = await hotel('anual');
    await startCardSubscription(
      h.headers,
      h.slug,
      { plan: 'ESSENCIAL', cycle: 'YEARLY', payerEmail: h.email },
      deps(),
    );
    expect(mp.callsTo('createPreapproval')[0]!.args[0]).toMatchObject({
      frequency: 12,
      amountCents: 99000,
    });
  });

  it('repetida com o mesmo plano devolve o mesmo init_point; outro plano cancela o antigo', async () => {
    const h = await hotel('reuse');
    const first = await startCardSubscription(h.headers, h.slug, POUSADA_MENSAL, deps());
    const again = await startCardSubscription(
      h.headers,
      h.slug,
      POUSADA_MENSAL,
      deps(new Date(NOW.getTime() + 60 * 60 * 1000)),
    );
    expect(again.initPoint).toBe(first.initPoint);
    expect(mp.callsTo('createPreapproval')).toHaveLength(1);

    await startCardSubscription(
      h.headers,
      h.slug,
      { ...POUSADA_MENSAL, plan: 'HOTEL' },
      deps(new Date(NOW.getTime() + 2 * 60 * 60 * 1000)),
    );
    expect(mp.callsTo('createPreapproval')).toHaveLength(2);
    const rows = await cardRows(h.tenantId);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ status: 'CANCELLED', init_point: null });
    expect(rows[0]!.cancelled_at).not.toBeNull();
    expect(mp.preapprovals.get(rows[0]!.preapproval_id)?.status).toBe('cancelled');
    expect(rows[1]).toMatchObject({ status: 'PENDING', card_plan: 'HOTEL', card_amount: 34900 });
    expect((await subscriptionOf(h.tenantId)).card_preapproval_id).toBe(rows[1]!.id);
  });

  it('com o cartão AUTHORIZED recusa com CardAlreadyActiveError', async () => {
    const h = await hotel('ativo');
    await startCardSubscription(h.headers, h.slug, POUSADA_MENSAL, deps());
    await authorize((await cardRows(h.tenantId))[0]!.preapproval_id);
    await expect(
      startCardSubscription(h.headers, h.slug, POUSADA_MENSAL, deps()),
    ).rejects.toBeInstanceOf(CardAlreadyActiveError);
    expect(mp.callsTo('createPreapproval')).toHaveLength(1);
  });

  it('sem documento recusa; quartos acima do plano recusa', async () => {
    const semDoc = await hotel('semdoc', { document: false });
    await expect(
      startCardSubscription(semDoc.headers, semDoc.slug, POUSADA_MENSAL, deps()),
    ).rejects.toBeInstanceOf(BillingDocumentMissingError);

    const h = await hotel('lim');
    const type = await createRoomTypeAsOwner(owner, h.tenantId);
    for (let i = 0; i < 13; i++) {
      await createRoomAsOwner(owner, h.tenantId, type.id, { name: `Q${i}` });
    }
    await owner.query(`update tenant set status = 'ACTIVE' where id = $1`, [h.tenantId]);
    const error = await startCardSubscription(
      h.headers,
      h.slug,
      { ...POUSADA_MENSAL, plan: 'ESSENCIAL' },
      deps(),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RoomLimitError);
    expect(mp.callsTo('createPreapproval')).toHaveLength(0);
    expect(await cardRows(h.tenantId)).toHaveLength(0);
  });

  it('com um Pix PENDING aberto, o Pix vira CANCELLED (e é cancelado no MP)', async () => {
    const h = await hotel('pix');
    const pix = await createSubscriptionCharge(
      h.headers,
      h.slug,
      { plan: 'POUSADA', billingCycle: 'MONTHLY' },
      deps(),
    );
    await startCardSubscription(h.headers, h.slug, POUSADA_MENSAL, deps());
    const { rows } = await owner.query<{ status: string; provider_payment_id: string }>(
      `select status::text, provider_payment_id from subscription_payment where id = $1`,
      [pix.id],
    );
    expect(rows[0]!.status).toBe('CANCELLED');
    expect(mp.callsTo('cancelPayment').map((c) => c.args[0])).toContain(
      rows[0]!.provider_payment_id,
    );
  });

  it('falha do MP ao criar: nada gravado e o Pix aberto continua', async () => {
    const h = await hotel('falha');
    const pix = await createSubscriptionCharge(
      h.headers,
      h.slug,
      { plan: 'POUSADA', billingCycle: 'MONTHLY' },
      deps(),
    );
    mp.failNext('UNAVAILABLE');
    await expect(startCardSubscription(h.headers, h.slug, POUSADA_MENSAL, deps())).rejects.toThrow(
      'Não deu para ativar o cartão agora. Tente de novo em alguns minutos.',
    );
    expect(await cardRows(h.tenantId)).toHaveLength(0);
    const { rows } = await owner.query<{ status: string }>(
      `select status::text from subscription_payment where id = $1`,
      [pix.id],
    );
    expect(rows[0]!.status).toBe('PENDING');
  });

  it('flag desligada → CardSubscriptionUnavailableError; o cancelamento continua funcionando', async () => {
    const h = await hotel('flag');
    await startCardSubscription(h.headers, h.slug, POUSADA_MENSAL, deps());
    const row = (await cardRows(h.tenantId))[0]!;
    await authorize(row.preapproval_id);

    delete process.env.MP_PLATFORM_CARD_ENABLED;
    await expect(
      startCardSubscription(h.headers, h.slug, POUSADA_MENSAL, deps()),
    ).rejects.toBeInstanceOf(CardSubscriptionUnavailableError);
    await expect(
      startCardSubscription(h.headers, h.slug, POUSADA_MENSAL, { ...deps(), platform: null }),
    ).rejects.toBeInstanceOf(CardSubscriptionUnavailableError);

    await expect(cancelCardSubscription(h.headers, h.slug, deps())).resolves.toBe('CANCELLED');
    expect((await cardRows(h.tenantId))[0]!.status).toBe('CANCELLED');
    expect(mp.preapprovals.get(row.preapproval_id)?.status).toBe('cancelled');
  });

  it('payerEmail diferente do login vai só ao MP (Review Focus 5)', async () => {
    const h = await hotel('payer');
    await startCardSubscription(
      h.headers,
      h.slug,
      { ...POUSADA_MENSAL, payerEmail: 'outro@mp.com' },
      deps(),
    );
    await authorize((await cardRows(h.tenantId))[0]!.preapproval_id);
    await changeCardPlan(h.headers, h.slug, { plan: 'HOTEL' }, deps());
    await cancelCardSubscription(h.headers, h.slug, deps());

    expect(JSON.stringify(mp.calls)).toContain('outro@mp.com');
    const { rows } = await owner.query<{ dump: string }>(
      `select coalesce((select json_agg(a)::text from audit_log a where a.tenant_id = $1), '')
           || coalesce((select json_agg(c)::text from card_preapproval c where c.tenant_id = $1), '')
           || coalesce((select json_agg(b)::text from billing_notification b where b.tenant_id = $1), '')
           as dump`,
      [h.tenantId],
    );
    expect(rows[0]!.dump).toContain('card_started');
    expect(rows[0]!.dump).not.toContain('outro@mp.com');
  });

  it('só o Dono ativa, cancela e troca o plano', async () => {
    const h = await hotel('perm');
    const email = `ger-${randomUUID().slice(0, 6)}@example.com`;
    const res = await getAuth().api.signUpEmail({
      body: { name: 'Gerente', email, password: PASSWORD },
    });
    await owner.query(
      `insert into member (id, organization_id, user_id, role, created_at)
       values (gen_random_uuid(), $1, $2, 'manager', now())`,
      [h.tenantId, res.user.id],
    );
    const manager = await signInHeaders(email, PASSWORD);
    await expect(
      startCardSubscription(manager, h.slug, POUSADA_MENSAL, deps()),
    ).rejects.toBeInstanceOf(ForbiddenError);
    await expect(cancelCardSubscription(manager, h.slug, deps())).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    await expect(changeCardPlan(manager, h.slug, { plan: 'HOTEL' }, deps())).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    expect(mp.calls).toHaveLength(0);
  });
});

describe('cancelCardSubscription', () => {
  it('cancela no MP e no banco; o período pago não muda', async () => {
    const h = await hotel('cancel');
    const end = new Date(NOW.getTime() + 40 * DAY);
    await owner.query(`update subscription set current_period_end = $2 where tenant_id = $1`, [
      h.tenantId,
      end,
    ]);
    await startCardSubscription(h.headers, h.slug, POUSADA_MENSAL, deps());
    const row = (await cardRows(h.tenantId))[0]!;
    await authorize(row.preapproval_id);

    await expect(cancelCardSubscription(h.headers, h.slug, deps())).resolves.toBe('CANCELLED');
    const after = (await cardRows(h.tenantId))[0]!;
    expect(after).toMatchObject({ status: 'CANCELLED', init_point: null });
    expect(after.cancelled_at).toEqual(NOW);
    expect(mp.preapprovals.get(row.preapproval_id)?.status).toBe('cancelled');
    expect((await subscriptionOf(h.tenantId)).current_period_end).toEqual(end);

    const { rows } = await owner.query<{ metadata: { by: string } }>(
      `select metadata from audit_log where tenant_id = $1 and action = 'subscription.card_cancelled'`,
      [h.tenantId],
    );
    expect(rows.map((r) => r.metadata.by)).toEqual(['owner']);

    // De novo: nada a cancelar.
    await expect(cancelCardSubscription(h.headers, h.slug, deps())).resolves.toBe('NOOP');
  });

  it('pelo admin, sem sessão do hotel; já cancelado no MP só fecha no banco', async () => {
    const h = await hotel('admin');
    await startCardSubscription(h.headers, h.slug, POUSADA_MENSAL, deps());
    const row = (await cardRows(h.tenantId))[0]!;
    await authorize(row.preapproval_id);
    mp.fakeCancelPreapproval(row.preapproval_id);

    await expect(cancelCardSubscriptionCore(h.tenantId, 'admin', h.userId, deps())).resolves.toBe(
      'CANCELLED',
    );
    expect((await cardRows(h.tenantId))[0]!.status).toBe('CANCELLED');
    const { rows } = await owner.query<{ metadata: { by: string } }>(
      `select metadata from audit_log where tenant_id = $1 and action = 'subscription.card_cancelled'`,
      [h.tenantId],
    );
    expect(rows.map((r) => r.metadata.by)).toEqual(['admin']);
  });

  it('falha do MP: o banco não muda', async () => {
    const h = await hotel('cfail');
    await startCardSubscription(h.headers, h.slug, POUSADA_MENSAL, deps());
    await authorize((await cardRows(h.tenantId))[0]!.preapproval_id);
    mp.failNext('UNAVAILABLE');
    mp.failNext('UNAVAILABLE');
    await expect(cancelCardSubscription(h.headers, h.slug, deps())).rejects.toThrow(
      'Não deu para cancelar no Mercado Pago. Tente de novo.',
    );
    expect((await cardRows(h.tenantId))[0]!.status).toBe('AUTHORIZED');
  });
});

describe('changeCardPlan', () => {
  async function activeHotel(tag: string): Promise<Hotel & { preapprovalId: string }> {
    const h = await hotel(tag);
    await startCardSubscription(h.headers, h.slug, POUSADA_MENSAL, deps());
    const preapprovalId = (await cardRows(h.tenantId))[0]!.preapproval_id;
    await authorize(preapprovalId);
    return { ...h, preapprovalId };
  }

  it('atualiza o valor no MP e grava card_plan e card_amount; Subscription.plan não muda', async () => {
    const h = await activeHotel('troca');
    const planBefore = (await subscriptionOf(h.tenantId)).plan;
    await changeCardPlan(h.headers, h.slug, { plan: 'HOTEL' }, deps());

    const updates = mp.callsTo('updatePreapproval');
    expect(updates).toHaveLength(1);
    expect(updates[0]!.args).toEqual([h.preapprovalId, { amountCents: 34900 }]);
    expect(mp.preapprovals.get(h.preapprovalId)?.amountCents).toBe(34900);
    expect((await cardRows(h.tenantId))[0]).toMatchObject({
      card_plan: 'HOTEL',
      card_amount: 34900,
      card_amount_pending: null,
    });
    expect((await subscriptionOf(h.tenantId)).plan).toBe(planBefore);

    const { rows } = await owner.query<{ metadata: Record<string, unknown> }>(
      `select metadata from audit_log
        where tenant_id = $1 and action = 'subscription.card_amount_changed'`,
      [h.tenantId],
    );
    expect(rows.map((r) => r.metadata)).toEqual([{ from: 19900, to: 34900, plan: 'HOTEL' }]);
  });

  it('falha do MP: nada muda e a mensagem pede para tentar de novo', async () => {
    const h = await activeHotel('tfail');
    mp.failNext('UNAVAILABLE');
    const error = await changeCardPlan(h.headers, h.slug, { plan: 'HOTEL' }, deps()).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(CardPlanChangeError);
    expect((error as Error).message).toBe(
      'Não deu para atualizar o valor no Mercado Pago. Tente de novo.',
    );
    expect((await cardRows(h.tenantId))[0]).toMatchObject({
      card_plan: 'POUSADA',
      card_amount: 19900,
      card_amount_pending: null,
    });
    expect(mp.preapprovals.get(h.preapprovalId)?.amountCents).toBe(19900);
  });

  it('falha do MP com pendente do desconto de fundador → o pendente anterior volta', async () => {
    const h = await activeHotel('tfounder');
    // O admin ligou o fundador e o MP falhou: 9950 ficou pendente, o MP cobra 19900.
    await owner.query(`update subscription set founder_discount = true where tenant_id = $1`, [
      h.tenantId,
    ]);
    await owner.query(
      `update card_preapproval set card_amount_pending = 9950 where preapproval_id = $1`,
      [h.preapprovalId],
    );
    mp.failNext('UNAVAILABLE');
    await expect(
      changeCardPlan(h.headers, h.slug, { plan: 'HOTEL' }, deps()),
    ).rejects.toBeInstanceOf(CardPlanChangeError);
    // A divergência continua visível: o pendente do fundador não some.
    expect((await cardRows(h.tenantId))[0]).toMatchObject({
      card_plan: 'POUSADA',
      card_amount: 19900,
      card_amount_pending: 9950,
    });
  });

  it('com PAUSED pede para reativar no Mercado Pago', async () => {
    const h = await activeHotel('pausa');
    await mp.updatePreapproval(FAKE_PLATFORM_TOKEN, h.preapprovalId, { status: 'paused' });
    await owner.query(`update card_preapproval set status = 'PAUSED' where preapproval_id = $1`, [
      h.preapprovalId,
    ]);
    await expect(changeCardPlan(h.headers, h.slug, { plan: 'HOTEL' }, deps())).rejects.toThrow(
      'Reative o cartão no Mercado Pago antes de trocar de plano.',
    );
    expect((await cardRows(h.tenantId))[0]).toMatchObject({
      card_plan: 'POUSADA',
      card_amount_pending: null,
    });
  });

  it('plano com menos quartos que os ativos é recusado', async () => {
    const h = await activeHotel('tlim');
    const type = await createRoomTypeAsOwner(owner, h.tenantId);
    for (let i = 0; i < 13; i++) {
      await createRoomAsOwner(owner, h.tenantId, type.id, { name: `Q${i}` });
    }
    await expect(
      changeCardPlan(h.headers, h.slug, { plan: 'ESSENCIAL' }, deps()),
    ).rejects.toBeInstanceOf(RoomLimitError);
    expect(mp.callsTo('updatePreapproval')).toHaveLength(0);
  });
});
