import { randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// Antes do primeiro `sealSecret`: o documento é cifrado com esta chave.
process.env.PAYMENTS_ENCRYPTION_KEY = randomBytes(32).toString('base64');

import {
  cancelCardSubscriptionCore,
  changeCardPlan,
  startCardSubscription,
} from '@/modules/billing/card-subscription';
import {
  syncAuthorizedPayment,
  syncCardPaymentReversal,
  syncCardSubscription,
} from '@/modules/billing/card-sync';
import { FAKE_PLATFORM_TOKEN, type PlatformMp } from '@/modules/billing/platform-mp';
import { createSubscriptionCharge, saveBillingDocument } from '@/modules/billing/subscription';
import { subscriptionState } from '@/modules/billing/state';
import { addCalendarMonths, syncSubscriptionPayment } from '@/modules/billing/subscription-sync';
import { diffDays, todayIn } from '@/lib/dates';
import { MpError } from '@/modules/payments/mp/client';
import { FakeMp } from '@/modules/payments/mp/fake-client';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { db } from '@/server/db/client';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';

const PASSWORD = 'senha-super-segura';
const NOW = new Date('2034-06-10T15:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const TRIAL_END = new Date(NOW.getTime() + 20 * DAY);
const CNPJ = '11.222.333/0001-81';
const APP_URL = 'https://phzm.example.com';

let owner: pg.Client;
let mp: FakeMp;
let platform: PlatformMp;

interface Hotel {
  tenantId: string;
  slug: string;
  headers: Headers;
  userId: string;
}

async function hotel(tag: string): Promise<Hotel> {
  const suffix = `csync-${tag}-${randomUUID().slice(0, 6)}`;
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
  await owner.query(`update tenant set trial_ends_at = $2 where id = $1`, [
    reg.tenantId,
    TRIAL_END,
  ]);
  const headers = await signInHeaders(email, PASSWORD);
  await saveBillingDocument(headers, slug, { document: CNPJ });
  const { rows } = await owner.query<{ id: string }>(`select id from "user" where email = $1`, [
    email,
  ]);
  return { tenantId: reg.tenantId, slug, headers, userId: rows[0]!.id };
}

const deps = (now = NOW) => ({ now: () => now, platform, appUrl: APP_URL });

const POUSADA_MENSAL = { plan: 'POUSADA', cycle: 'MONTHLY', payerEmail: 'dono@mp.com' } as const;

async function cardRows(tenantId: string) {
  const { rows } = await owner.query<{
    id: string;
    preapproval_id: string;
    status: string;
    card_plan: string;
    card_amount: number;
    card_amount_pending: number | null;
    init_point: string | null;
    authorized_at: Date | null;
    cancelled_at: Date | null;
  }>(
    `select id, preapproval_id, status::text, card_plan::text, card_amount, card_amount_pending,
            init_point, authorized_at, cancelled_at
       from card_preapproval where tenant_id = $1 order by created_at, id`,
    [tenantId],
  );
  return rows;
}

async function cardPayments(tenantId: string) {
  const { rows } = await owner.query<{
    id: string;
    status: string;
    plan: string;
    amount: number;
    provider_payment_id: string | null;
    provider_authorized_payment_id: string | null;
    reversed_at: Date | null;
    reversal_status: string | null;
  }>(
    `select id, status::text, plan::text, amount, provider_payment_id,
            provider_authorized_payment_id, reversed_at, reversal_status
       from subscription_payment where tenant_id = $1 and method = 'CARD_MP'
      order by created_at, id`,
    [tenantId],
  );
  return rows;
}

async function subscriptionOf(tenantId: string) {
  const { rows } = await owner.query<{
    plan: string;
    current_period_end: Date | null;
    status: string;
  }>(
    `select s.plan::text, s.current_period_end, t.status::text
       from subscription s join tenant t on t.id = s.tenant_id where s.tenant_id = $1`,
    [tenantId],
  );
  return rows[0]!;
}

async function audits(tenantId: string, action: string) {
  const { rows } = await owner.query<{
    entity_id: string | null;
    metadata: Record<string, unknown>;
  }>(
    `select entity_id, metadata from audit_log where tenant_id = $1 and action = $2
      order by created_at, id`,
    [tenantId, action],
  );
  return rows;
}

async function notifications(tenantId: string, kind: string) {
  const { rows } = await owner.query<{ dedupe_key: string }>(
    `select dedupe_key from billing_notification where tenant_id = $1 and kind = $2`,
    [tenantId, kind],
  );
  return rows;
}

/** Ativa e autoriza o cartão pelo sync (o caminho real). */
async function activate(h: Hotel, input = POUSADA_MENSAL) {
  await startCardSubscription(h.headers, h.slug, input, deps());
  const rows = await cardRows(h.tenantId);
  const row = rows[rows.length - 1]!;
  mp.fakeAuthorizePreapproval(row.preapproval_id);
  await syncCardSubscription(h.tenantId, row.preapproval_id, deps());
  return row;
}

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

beforeEach(() => {
  process.env.MP_PLATFORM_CARD_ENABLED = '1';
  mp = new FakeMp({ idBase: 3_000_000_000 + Math.floor(Math.random() * 1_000_000_000) });
  platform = { client: mp, accessToken: FAKE_PLATFORM_TOKEN };
});

afterEach(() => {
  delete process.env.MP_PLATFORM_CARD_ENABLED;
});

afterAll(async () => {
  await owner.end();
  await db.$disconnect();
});

describe('syncCardSubscription', () => {
  it('autorizado no MP → AUTHORIZED, init_point apagado e audit da mudança', async () => {
    const h = await hotel('auth');
    await startCardSubscription(h.headers, h.slug, POUSADA_MENSAL, deps());
    const row = (await cardRows(h.tenantId))[0]!;

    // Ainda pendente no MP: nada muda.
    await expect(syncCardSubscription(h.tenantId, row.preapproval_id, deps())).resolves.toBe(
      'UNCHANGED',
    );

    mp.fakeAuthorizePreapproval(row.preapproval_id);
    await expect(syncCardSubscription(h.tenantId, row.preapproval_id, deps())).resolves.toBe(
      'CHANGED',
    );
    const after = (await cardRows(h.tenantId))[0]!;
    expect(after).toMatchObject({ status: 'AUTHORIZED', init_point: null });
    expect(after.authorized_at).toEqual(NOW);
    expect(
      (await audits(h.tenantId, 'subscription.card_status_changed')).map((a) => a.metadata),
    ).toContainEqual({ from: 'PENDING', to: 'AUTHORIZED' });
    expect(mp.calls.every((c) => c.accessToken === FAKE_PLATFORM_TOKEN)).toBe(true);

    // De novo: nada a mudar.
    await expect(syncCardSubscription(h.tenantId, row.preapproval_id, deps())).resolves.toBe(
      'UNCHANGED',
    );
  });

  it('PENDING autorizado depois de o vencimento mudar (Pix pago) → double_charge_possible', async () => {
    const h = await hotel('stale');
    // Hotel em atraso: o checkout nasce com start_date = agora + 10 min.
    await owner.query(`update tenant set trial_ends_at = $2, status = 'PAST_DUE' where id = $1`, [
      h.tenantId,
      new Date(NOW.getTime() - 2 * DAY),
    ]);
    await startCardSubscription(h.headers, h.slug, POUSADA_MENSAL, deps());
    const row = (await cardRows(h.tenantId))[0]!;
    // O Dono paga um Pix antes de concluir o checkout: o vencimento anda 1 mês.
    const pix = await createSubscriptionCharge(
      h.headers,
      h.slug,
      { plan: 'POUSADA', billingCycle: 'MONTHLY' },
      deps(),
    );
    const { rows } = await owner.query<{ provider_payment_id: string }>(
      `select provider_payment_id from subscription_payment where id = $1`,
      [pix.id],
    );
    mp.approve(rows[0]!.provider_payment_id);
    await syncSubscriptionPayment(h.tenantId, pix.id, deps());

    mp.fakeAuthorizePreapproval(row.preapproval_id);
    await expect(syncCardSubscription(h.tenantId, row.preapproval_id, deps())).resolves.toBe(
      'CHANGED',
    );
    expect((await cardRows(h.tenantId))[0]!.status).toBe('AUTHORIZED');
    const double = await audits(h.tenantId, 'subscription.double_charge_possible');
    expect(double).toHaveLength(1);
    expect(double[0]!.entity_id).toBe(row.id);
    expect(double[0]!.metadata).toMatchObject({ alert: true, reason: 'card_start_stale' });
    // De novo: nada a mais.
    await syncCardSubscription(h.tenantId, row.preapproval_id, deps());
    expect(await audits(h.tenantId, 'subscription.double_charge_possible')).toHaveLength(1);
  });

  it('PENDING de hotel em atraso cobrado antes do webhook do preapproval → sem alarme falso', async () => {
    const h = await hotel('stalefalse');
    await owner.query(`update tenant set trial_ends_at = $2, status = 'PAST_DUE' where id = $1`, [
      h.tenantId,
      new Date(NOW.getTime() - 2 * DAY),
    ]);
    await startCardSubscription(h.headers, h.slug, POUSADA_MENSAL, deps());
    const row = (await cardRows(h.tenantId))[0]!;
    // O MP cobra no start_date (agora + 10 min) e o webhook da cobrança chega primeiro: a linha
    // local ainda está PENDING e o vencimento anda por causa do próprio cartão.
    const chargedAt = new Date(NOW.getTime() + 10 * 60 * 1000);
    const ap = mp.fakeChargePreapproval(row.preapproval_id, { outcome: 'approved' });
    await expect(syncAuthorizedPayment(h.tenantId, ap.id, deps(chargedAt))).resolves.toBe(
      'APPROVED',
    );
    expect((await cardRows(h.tenantId))[0]!.status).toBe('PENDING');

    mp.fakeAuthorizePreapproval(row.preapproval_id);
    const later = new Date(NOW.getTime() + 20 * 60 * 1000);
    await expect(syncCardSubscription(h.tenantId, row.preapproval_id, deps(later))).resolves.toBe(
      'CHANGED',
    );
    expect((await cardRows(h.tenantId))[0]!.status).toBe('AUTHORIZED');
    expect(await audits(h.tenantId, 'subscription.double_charge_possible')).toHaveLength(0);
  });

  it('Pix pago depois do PENDING e o cartão cobrado antes do webhook do preapproval → alerta', async () => {
    const h = await hotel('stalepix');
    await owner.query(`update tenant set trial_ends_at = $2, status = 'PAST_DUE' where id = $1`, [
      h.tenantId,
      new Date(NOW.getTime() - 2 * DAY),
    ]);
    await startCardSubscription(h.headers, h.slug, POUSADA_MENSAL, deps());
    const row = (await cardRows(h.tenantId))[0]!;
    // O Dono paga um Pix antes de concluir o checkout; o MP cobra o cartão no start_date velho.
    const pix = await createSubscriptionCharge(
      h.headers,
      h.slug,
      { plan: 'POUSADA', billingCycle: 'MONTHLY' },
      deps(),
    );
    const { rows } = await owner.query<{ provider_payment_id: string }>(
      `select provider_payment_id from subscription_payment where id = $1`,
      [pix.id],
    );
    mp.approve(rows[0]!.provider_payment_id);
    await syncSubscriptionPayment(h.tenantId, pix.id, deps());
    const chargedAt = new Date(NOW.getTime() + 10 * 60 * 1000);
    const ap = mp.fakeChargePreapproval(row.preapproval_id, { outcome: 'approved' });
    await syncAuthorizedPayment(h.tenantId, ap.id, deps(chargedAt));

    mp.fakeAuthorizePreapproval(row.preapproval_id);
    await syncCardSubscription(
      h.tenantId,
      row.preapproval_id,
      deps(new Date(NOW.getTime() + 20 * 60 * 1000)),
    );
    const double = await audits(h.tenantId, 'subscription.double_charge_possible');
    expect(double.map((a) => a.metadata.reason)).toContain('card_start_stale');
  });

  it('PENDING autorizado com o vencimento igual → sem double_charge_possible', async () => {
    const h = await hotel('fresh');
    await activate(h);
    expect(await audits(h.tenantId, 'subscription.double_charge_possible')).toHaveLength(0);
  });

  it('cancelado pelo MP → CANCELLED, audit by provider e uma CARD_CANCELLED', async () => {
    const h = await hotel('provcancel');
    const row = await activate(h);
    mp.fakeCancelPreapproval(row.preapproval_id);

    await expect(syncCardSubscription(h.tenantId, row.preapproval_id, deps())).resolves.toBe(
      'CHANGED',
    );
    await syncCardSubscription(h.tenantId, row.preapproval_id, deps());
    const after = (await cardRows(h.tenantId))[0]!;
    expect(after).toMatchObject({ status: 'CANCELLED', init_point: null });
    expect(after.cancelled_at).toEqual(NOW);
    expect(
      (await audits(h.tenantId, 'subscription.card_cancelled')).map((a) => a.metadata),
    ).toEqual([{ by: 'provider' }]);
    expect(await notifications(h.tenantId, 'CARD_CANCELLED')).toHaveLength(1);
  });

  it('PENDING encerrado pelo MP → só a mudança de status, sem CARD_CANCELLED', async () => {
    const h = await hotel('pendcancel');
    await startCardSubscription(h.headers, h.slug, POUSADA_MENSAL, deps());
    const row = (await cardRows(h.tenantId))[0]!;
    mp.fakeCancelPreapproval(row.preapproval_id);
    await expect(syncCardSubscription(h.tenantId, row.preapproval_id, deps())).resolves.toBe(
      'CHANGED',
    );
    expect((await cardRows(h.tenantId))[0]!.status).toBe('CANCELLED');
    expect(
      (await audits(h.tenantId, 'subscription.card_status_changed')).map((a) => a.metadata),
    ).toContainEqual({ from: 'PENDING', to: 'CANCELLED' });
    expect(await audits(h.tenantId, 'subscription.card_cancelled')).toHaveLength(0);
    expect(await notifications(h.tenantId, 'CARD_CANCELLED')).toHaveLength(0);
  });

  it('webhook do nosso cancelamento chega antes de gravar → o audit by owner fica', async () => {
    const h = await hotel('racecancel');
    const row = await activate(h);
    const update = mp.updatePreapproval.bind(mp);
    // O sync roda entre o MP cancelar e o core gravar no banco.
    mp.updatePreapproval = async (...args: Parameters<FakeMp['updatePreapproval']>) => {
      const result = await update(...args);
      await syncCardSubscription(h.tenantId, row.preapproval_id, deps());
      return result;
    };
    await expect(cancelCardSubscriptionCore(h.tenantId, 'owner', h.userId, deps())).resolves.toBe(
      'CANCELLED',
    );
    expect(
      (await audits(h.tenantId, 'subscription.card_cancelled')).map((a) => a.metadata.by),
    ).toContain('owner');
    // Cancelar de novo: NOOP e nenhum audit a mais.
    mp.updatePreapproval = update;
    await expect(cancelCardSubscriptionCore(h.tenantId, 'owner', h.userId, deps())).resolves.toBe(
      'NOOP',
    );
    expect(
      (await audits(h.tenantId, 'subscription.card_cancelled')).filter(
        (a) => a.metadata.by === 'owner',
      ),
    ).toHaveLength(1);
  });

  it('cancelado por nós → sem CARD_CANCELLED', async () => {
    const h = await hotel('ourcancel');
    const row = await activate(h);
    await cancelCardSubscriptionCore(h.tenantId, 'owner', h.userId, deps());
    await expect(syncCardSubscription(h.tenantId, row.preapproval_id, deps())).resolves.toBe(
      'UNCHANGED',
    );
    expect(await notifications(h.tenantId, 'CARD_CANCELLED')).toHaveLength(0);
  });

  it('valor do MP diferente do card_amount e sem pendente → card_amount_drift (uma vez)', async () => {
    const h = await hotel('drift');
    const row = await activate(h);
    mp.preapprovals.set(row.preapproval_id, {
      ...mp.preapprovals.get(row.preapproval_id)!,
      amountCents: 34900,
    });
    await syncCardSubscription(h.tenantId, row.preapproval_id, deps());
    await syncCardSubscription(h.tenantId, row.preapproval_id, deps());
    const drift = await audits(h.tenantId, 'subscription.card_amount_drift');
    expect(drift).toHaveLength(1);
    expect(drift[0]!.metadata).toMatchObject({ alert: true, expected: 19900, received: 34900 });
    expect((await cardRows(h.tenantId))[0]!.card_amount).toBe(19900);
  });

  it('card_amount_pending igual ao do MP (troca para HOTEL que caiu) → plano e valor juntos', async () => {
    const h = await hotel('pending');
    const row = await activate(h);
    await owner.query(`update card_preapproval set card_amount_pending = 34900 where id = $1`, [
      row.id,
    ]);
    mp.preapprovals.set(row.preapproval_id, {
      ...mp.preapprovals.get(row.preapproval_id)!,
      amountCents: 34900,
    });
    await expect(syncCardSubscription(h.tenantId, row.preapproval_id, deps())).resolves.toBe(
      'CHANGED',
    );
    const after = (await cardRows(h.tenantId))[0]!;
    expect(after).toMatchObject({
      card_amount: 34900,
      card_amount_pending: null,
      card_plan: 'HOTEL',
    });
    expect(await audits(h.tenantId, 'subscription.card_amount_drift')).toHaveLength(0);
    expect(
      (await audits(h.tenantId, 'subscription.card_amount_changed')).map((a) => a.metadata),
    ).toContainEqual({ from: 19900, to: 34900, plan: 'HOTEL', by: 'sync' });

    // A cobrança seguinte sai com o plano novo e sem alerta de valor.
    const ap = mp.fakeChargePreapproval(row.preapproval_id, { outcome: 'approved' });
    await syncAuthorizedPayment(h.tenantId, ap.id, deps());
    expect((await cardPayments(h.tenantId))[0]).toMatchObject({ plan: 'HOTEL', amount: 34900 });
    expect(await audits(h.tenantId, 'subscription.card_amount_mismatch')).toHaveLength(0);
  });

  it('card_amount_pending do desconto de fundador → confirma só o valor', async () => {
    const h = await hotel('pendfounder');
    const row = await activate(h);
    await owner.query(`update subscription set founder_discount = true where tenant_id = $1`, [
      h.tenantId,
    ]);
    await owner.query(`update card_preapproval set card_amount_pending = 9950 where id = $1`, [
      row.id,
    ]);
    mp.preapprovals.set(row.preapproval_id, {
      ...mp.preapprovals.get(row.preapproval_id)!,
      amountCents: 9950,
    });
    await syncCardSubscription(h.tenantId, row.preapproval_id, deps());
    expect((await cardRows(h.tenantId))[0]!).toMatchObject({
      card_amount: 9950,
      card_amount_pending: null,
      card_plan: 'POUSADA',
    });
  });

  it('card_amount_pending que nenhum plano do ciclo cobra → card_amount_drift, nada confirmado', async () => {
    const h = await hotel('pendodd');
    const row = await activate(h);
    await owner.query(`update card_preapproval set card_amount_pending = 12345 where id = $1`, [
      row.id,
    ]);
    mp.preapprovals.set(row.preapproval_id, {
      ...mp.preapprovals.get(row.preapproval_id)!,
      amountCents: 12345,
    });
    await syncCardSubscription(h.tenantId, row.preapproval_id, deps());
    await syncCardSubscription(h.tenantId, row.preapproval_id, deps());
    expect((await cardRows(h.tenantId))[0]!).toMatchObject({
      card_amount: 19900,
      card_amount_pending: 12345,
      card_plan: 'POUSADA',
    });
    const drift = await audits(h.tenantId, 'subscription.card_amount_drift');
    expect(drift).toHaveLength(1);
    expect(drift[0]!.metadata).toMatchObject({ alert: true, received: 12345, pending: 12345 });
  });

  it('NOT_FOUND no MP → IGNORED, nada muda', async () => {
    const h = await hotel('nf');
    await startCardSubscription(h.headers, h.slug, POUSADA_MENSAL, deps());
    const row = (await cardRows(h.tenantId))[0]!;
    mp.preapprovals.delete(row.preapproval_id);
    await expect(syncCardSubscription(h.tenantId, row.preapproval_id, deps())).resolves.toBe(
      'IGNORED',
    );
    expect((await cardRows(h.tenantId))[0]!.status).toBe('PENDING');
  });

  it('external_reference de outro hotel → IGNORED e auditado', async () => {
    const h = await hotel('foreign');
    await startCardSubscription(h.headers, h.slug, POUSADA_MENSAL, deps());
    const row = (await cardRows(h.tenantId))[0]!;
    mp.preapprovals.set(row.preapproval_id, {
      ...mp.preapprovals.get(row.preapproval_id)!,
      status: 'authorized',
      externalReference: `sub:${randomUUID()}`,
    });
    await expect(syncCardSubscription(h.tenantId, row.preapproval_id, deps())).resolves.toBe(
      'IGNORED',
    );
    // A varredura repete: um alerta só por status do MP.
    await syncCardSubscription(h.tenantId, row.preapproval_id, deps());
    expect((await cardRows(h.tenantId))[0]!.status).toBe('PENDING');
    const foreign = await audits(h.tenantId, 'subscription.card_foreign_preapproval');
    expect(foreign).toHaveLength(1);
    expect(foreign[0]!.metadata).toMatchObject({ alert: true });
  });

  it('preapproval de outro hotel (id desconhecido aqui) → IGNORED', async () => {
    const a = await hotel('ra');
    const b = await hotel('rb');
    await startCardSubscription(a.headers, a.slug, POUSADA_MENSAL, deps());
    const row = (await cardRows(a.tenantId))[0]!;
    await expect(syncCardSubscription(b.tenantId, row.preapproval_id, deps())).resolves.toBe(
      'IGNORED',
    );
  });
});

describe('syncAuthorizedPayment', () => {
  it('aprovada → linha CARD_MP, período + 1 mês, ACTIVE e PAYMENT_CONFIRMED', async () => {
    const h = await hotel('charge');
    const row = await activate(h);
    const ap = mp.fakeChargePreapproval(row.preapproval_id, { outcome: 'approved' });

    await expect(syncAuthorizedPayment(h.tenantId, ap.id, deps())).resolves.toBe('APPROVED');
    const payments = await cardPayments(h.tenantId);
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({
      status: 'APPROVED',
      plan: 'POUSADA',
      amount: 19900,
      provider_payment_id: ap.paymentId,
      provider_authorized_payment_id: ap.id,
    });
    const sub = await subscriptionOf(h.tenantId);
    expect(sub.current_period_end).toEqual(addCalendarMonths(TRIAL_END, 1));
    expect(sub.status).toBe('ACTIVE');
    expect(await notifications(h.tenantId, 'PAYMENT_CONFIRMED')).toEqual([
      { dedupe_key: `paid:${payments[0]!.id}` },
    ]);
    expect(await audits(h.tenantId, 'subscription.card_amount_mismatch')).toHaveLength(0);
    expect(await audits(h.tenantId, 'subscription.card_late_payment')).toHaveLength(0);

    await expect(syncAuthorizedPayment(h.tenantId, ap.id, deps())).resolves.toBe('ALREADY');
  });

  it('duas chamadas simultâneas da mesma cobrança → uma linha, período somado uma vez', async () => {
    const h = await hotel('race');
    const row = await activate(h);
    const ap = mp.fakeChargePreapproval(row.preapproval_id, { outcome: 'approved' });

    const results = await Promise.all([
      syncAuthorizedPayment(h.tenantId, ap.id, deps()),
      syncAuthorizedPayment(h.tenantId, ap.id, deps()),
    ]);
    expect(results.sort()).toEqual(['ALREADY', 'APPROVED']);
    expect(await cardPayments(h.tenantId)).toHaveLength(1);
    expect((await subscriptionOf(h.tenantId)).current_period_end).toEqual(
      addCalendarMonths(TRIAL_END, 1),
    );
  });

  it('recusada → período igual e uma CARD_PAYMENT_FAILED, mesmo chamando de novo', async () => {
    const h = await hotel('reject');
    const row = await activate(h);
    const ap = mp.fakeChargePreapproval(row.preapproval_id, { outcome: 'rejected' });

    await expect(syncAuthorizedPayment(h.tenantId, ap.id, deps())).resolves.toBe('FAILED');
    await syncAuthorizedPayment(h.tenantId, ap.id, deps());
    expect(await cardPayments(h.tenantId)).toHaveLength(0);
    expect((await subscriptionOf(h.tenantId)).current_period_end).toBeNull();
    expect(await notifications(h.tenantId, 'CARD_PAYMENT_FAILED')).toEqual([
      { dedupe_key: `card_failed:${ap.id}` },
    ]);
    const failed = await audits(h.tenantId, 'subscription.card_payment_failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]!.entity_id).toBe(row.id);
  });

  it('recycling → CARD_PAYMENT_FAILED, nada creditado', async () => {
    const h = await hotel('recy');
    const row = await activate(h);
    const ap = mp.fakeChargePreapproval(row.preapproval_id, { outcome: 'recycling' });
    await expect(syncAuthorizedPayment(h.tenantId, ap.id, deps())).resolves.toBe('FAILED');
    expect(await cardPayments(h.tenantId)).toHaveLength(0);
    expect(await notifications(h.tenantId, 'CARD_PAYMENT_FAILED')).toHaveLength(1);
  });

  it('cobrança de preapproval substituído → creditada com card_late_payment', async () => {
    const h = await hotel('late');
    const old = await activate(h);
    await cancelCardSubscriptionCore(h.tenantId, 'owner', h.userId, deps());
    await startCardSubscription(h.headers, h.slug, POUSADA_MENSAL, deps());
    expect(await cardRows(h.tenantId)).toHaveLength(2);

    const ap = mp.fakeChargePreapproval(old.preapproval_id, { outcome: 'approved' });
    await expect(syncAuthorizedPayment(h.tenantId, ap.id, deps())).resolves.toBe('APPROVED');
    expect(await cardPayments(h.tenantId)).toHaveLength(1);
    const late = await audits(h.tenantId, 'subscription.card_late_payment');
    expect(late).toHaveLength(1);
    expect(late[0]!.metadata).toMatchObject({ alert: true });
  });

  it('valor diferente do card_amount → creditada com card_amount_mismatch', async () => {
    const h = await hotel('mismatch');
    const row = await activate(h);
    await owner.query(`update card_preapproval set card_amount = 18000 where id = $1`, [row.id]);
    const ap = mp.fakeChargePreapproval(row.preapproval_id, { outcome: 'approved' });

    await expect(syncAuthorizedPayment(h.tenantId, ap.id, deps())).resolves.toBe('APPROVED');
    expect((await cardPayments(h.tenantId))[0]!.amount).toBe(19900);
    const mismatch = await audits(h.tenantId, 'subscription.card_amount_mismatch');
    expect(mismatch).toHaveLength(1);
    expect(mismatch[0]!.metadata).toMatchObject({ alert: true, expected: 18000, received: 19900 });
  });

  it('plano trocado e cobrança seguinte → Subscription.plan é o novo', async () => {
    const h = await hotel('change');
    const row = await activate(h);
    const first = mp.fakeChargePreapproval(row.preapproval_id, { outcome: 'approved' });
    await syncAuthorizedPayment(h.tenantId, first.id, deps());
    expect((await subscriptionOf(h.tenantId)).plan).toBe('POUSADA');

    await changeCardPlan(h.headers, h.slug, { plan: 'HOTEL' }, deps());
    expect((await subscriptionOf(h.tenantId)).plan).toBe('POUSADA');

    const second = mp.fakeChargePreapproval(row.preapproval_id, { outcome: 'approved' });
    await expect(syncAuthorizedPayment(h.tenantId, second.id, deps())).resolves.toBe('APPROVED');
    expect((await subscriptionOf(h.tenantId)).plan).toBe('HOTEL');
    const payments = await cardPayments(h.tenantId);
    expect(payments.map((p) => [p.plan, p.amount])).toEqual([
      ['POUSADA', 19900],
      ['HOTEL', 34900],
    ]);
    expect(await audits(h.tenantId, 'subscription.card_amount_mismatch')).toHaveLength(0);
  });

  it('plano trocado e cobrança ainda com o valor antigo → plano do valor cobrado', async () => {
    const h = await hotel('oldamount');
    const row = await activate(h);
    await changeCardPlan(h.headers, h.slug, { plan: 'HOTEL' }, deps());
    // A cobrança já agendada no MP sai com o valor do POUSADA.
    const ap = mp.fakeChargePreapproval(row.preapproval_id, { outcome: 'approved' });
    mp.authorizedPayments.set(ap.id, { ...ap, amountCents: 19900 });
    mp.payments.set(ap.paymentId!, { ...mp.payments.get(ap.paymentId!)!, amountCents: 19900 });

    await expect(syncAuthorizedPayment(h.tenantId, ap.id, deps())).resolves.toBe('APPROVED');
    expect((await cardPayments(h.tenantId))[0]).toMatchObject({ plan: 'POUSADA', amount: 19900 });
    expect((await subscriptionOf(h.tenantId)).plan).toBe('POUSADA');
    const mismatch = await audits(h.tenantId, 'subscription.card_amount_mismatch');
    expect(mismatch).toHaveLength(1);
    expect(mismatch[0]!.metadata).toMatchObject({
      alert: true,
      expected: 34900,
      received: 19900,
      plan: 'POUSADA',
      cardPlan: 'HOTEL',
    });
  });

  it('desceu de plano e a cobrança saiu com o valor do plano maior → plano maior', async () => {
    const h = await hotel('downamount');
    const row = await activate(h);
    await changeCardPlan(h.headers, h.slug, { plan: 'ESSENCIAL' }, deps());
    const ap = mp.fakeChargePreapproval(row.preapproval_id, { outcome: 'approved' });
    mp.authorizedPayments.set(ap.id, { ...ap, amountCents: 19900 });
    mp.payments.set(ap.paymentId!, { ...mp.payments.get(ap.paymentId!)!, amountCents: 19900 });

    await syncAuthorizedPayment(h.tenantId, ap.id, deps());
    expect((await cardPayments(h.tenantId))[0]).toMatchObject({ plan: 'POUSADA', amount: 19900 });
    expect((await subscriptionOf(h.tenantId)).plan).toBe('POUSADA');
  });

  it('valor que nenhum plano cobra → card_plan, com o alerta', async () => {
    const h = await hotel('oddamount');
    const row = await activate(h);
    const ap = mp.fakeChargePreapproval(row.preapproval_id, { outcome: 'approved' });
    mp.payments.set(ap.paymentId!, { ...mp.payments.get(ap.paymentId!)!, amountCents: 12345 });

    await syncAuthorizedPayment(h.tenantId, ap.id, deps());
    expect((await cardPayments(h.tenantId))[0]).toMatchObject({ plan: 'POUSADA', amount: 12345 });
    const mismatch = await audits(h.tenantId, 'subscription.card_amount_mismatch');
    expect(mismatch[0]!.metadata).toMatchObject({ received: 12345, plan: 'POUSADA' });
  });

  it('fundador ligado e o MP ainda cobra o valor cheio → plano do valor cheio', async () => {
    const h = await hotel('founderfull');
    const row = await activate(h);
    await owner.query(`update subscription set founder_discount = true where tenant_id = $1`, [
      h.tenantId,
    ]);
    await owner.query(
      `update card_preapproval set card_amount = 9950, card_amount_pending = null where id = $1`,
      [row.id],
    );
    const ap = mp.fakeChargePreapproval(row.preapproval_id, { outcome: 'approved' });
    await syncAuthorizedPayment(h.tenantId, ap.id, deps());
    expect((await cardPayments(h.tenantId))[0]).toMatchObject({ plan: 'POUSADA', amount: 19900 });
  });

  it('NOT_FOUND em getAuthorizedPayment → IGNORED, nada muda nem é enfileirado', async () => {
    const h = await hotel('apnf');
    await activate(h);
    await expect(syncAuthorizedPayment(h.tenantId, '999999999', deps())).resolves.toBe('IGNORED');
    expect(await cardPayments(h.tenantId)).toHaveLength(0);
    const { rows } = await owner.query(`select 1 from billing_notification where tenant_id = $1`, [
      h.tenantId,
    ]);
    expect(rows).toHaveLength(0);
  });

  it('cobrança de um preapproval de outro hotel → IGNORED', async () => {
    const a = await hotel('apa');
    const b = await hotel('apb');
    const row = await activate(a);
    const ap = mp.fakeChargePreapproval(row.preapproval_id, { outcome: 'approved' });
    await expect(syncAuthorizedPayment(b.tenantId, ap.id, deps())).resolves.toBe('IGNORED');
    expect(await cardPayments(a.tenantId)).toHaveLength(0);
    expect(await cardPayments(b.tenantId)).toHaveLength(0);
  });
});

describe('folga do cartão ao longo do ano (spec §5.1, start_date)', () => {
  const TZ = 'America/Sao_Paulo';

  /** O dia em que o MP cobra no mês `k`: o dia do start_date, limitado ao tamanho do mês. */
  function mpChargeDate(start: Date, k: number): Date {
    const y = start.getUTCFullYear();
    const m = start.getUTCMonth() + k;
    const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
    return new Date(
      Date.UTC(
        y,
        m,
        Math.min(start.getUTCDate(), lastDay),
        start.getUTCHours(),
        start.getUTCMinutes(),
      ),
    );
  }

  // Meio-dia no fuso do hotel (15h UTC): o dia civil é o mesmo em UTC e no hotel.
  // Fim depois de 12 cobranças: quando fevereiro limita o dia (31, 30, 29), a cobrança desse mês
  // vai a 3 dias depois da recorrência seguinte (28/02 + 3) e o vencimento passa a esse dia; o
  // hotel ganha até 3 dias uma vez, nunca mais que isso, e a folga não cresce.
  it.each([
    ['31/01', '2034-01-31T15:00:00.000Z', '2035-02-03'],
    ['30/04', '2034-04-30T15:00:00.000Z', '2035-05-02'],
    ['29/01', '2034-01-29T15:00:00.000Z', '2035-02-01'],
    ['01/03', '2034-03-01T15:00:00.000Z', '2035-03-01'],
    ['03/03', '2034-03-03T15:00:00.000Z', '2035-03-03'],
  ])(
    'vencimento %s: 12 cobranças mensais, a folga fica entre 3 e 6 dias',
    async (_label, due, endAfterYear) => {
      const dueAt = new Date(due);
      const h = await hotel(`gap${dueAt.getUTCDate()}${dueAt.getUTCMonth()}`);
      await owner.query(`update tenant set trial_ends_at = $2 where id = $1`, [h.tenantId, dueAt]);
      const before = new Date(dueAt.getTime() - 10 * DAY);
      await startCardSubscription(h.headers, h.slug, POUSADA_MENSAL, deps(before));
      const row = (await cardRows(h.tenantId))[0]!;
      mp.fakeAuthorizePreapproval(row.preapproval_id);
      await syncCardSubscription(h.tenantId, row.preapproval_id, deps(before));
      const { rows } = await owner.query<{ start_date: Date }>(
        `select start_date from card_preapproval where id = $1`,
        [row.id],
      );
      const start = rows[0]!.start_date;
      expect(start).toEqual(new Date(dueAt.getTime() - 3 * DAY));

      // A folga: do dia em que o MP cobra até o vencimento que essa cobrança precisa evitar.
      const gaps: number[] = [];
      let paidUntil = dueAt;
      for (let k = 0; k < 12; k += 1) {
        const chargedAt = mpChargeDate(start, k);
        gaps.push(diffDays(todayIn(TZ, chargedAt), todayIn(TZ, paidUntil)));
        const ap = mp.fakeChargePreapproval(row.preapproval_id, { outcome: 'approved' });
        await expect(syncAuthorizedPayment(h.tenantId, ap.id, deps(chargedAt))).resolves.toBe(
          'APPROVED',
        );
        const sub = await subscriptionOf(h.tenantId);
        expect(sub.status).toBe('ACTIVE');
        paidUntil = sub.current_period_end!;
      }
      expect(
        gaps.every((gap) => gap >= 3 && gap <= 6),
        `folgas: ${gaps.join(', ')}`,
      ).toBe(true);
      const end = (await subscriptionOf(h.tenantId)).current_period_end!;
      expect(todayIn(TZ, end)).toBe(endAfterYear);
    },
  );

  /**
   * Cartão que cobra dia 28 (vencimento 31/03/2034): a cobrança de 28/03 sai com `outcome` e o
   * hotel fica PAST_DUE (o billing.tick de 01/04).
   */
  async function cardRefusedOn28March(
    tag: string,
    outcome: 'rejected' | 'recycling',
    input: { plan: 'POUSADA'; cycle: 'MONTHLY' | 'YEARLY'; payerEmail: string } = POUSADA_MENSAL,
  ) {
    const dueAt = new Date('2034-03-31T15:00:00.000Z');
    const h = await hotel(tag);
    await owner.query(`update tenant set trial_ends_at = $2 where id = $1`, [h.tenantId, dueAt]);
    const before = new Date(dueAt.getTime() - 10 * DAY);
    await startCardSubscription(h.headers, h.slug, input, deps(before));
    const row = (await cardRows(h.tenantId))[0]!;
    mp.fakeAuthorizePreapproval(row.preapproval_id);
    await syncCardSubscription(h.tenantId, row.preapproval_id, deps(before));
    const { rows } = await owner.query<{ start_date: Date }>(
      `select start_date from card_preapproval where id = $1`,
      [row.id],
    );
    const start = rows[0]!.start_date;
    expect(todayIn(TZ, start)).toBe('2034-03-28');

    const refused = mp.fakeChargePreapproval(row.preapproval_id, { outcome });
    await syncAuthorizedPayment(h.tenantId, refused.id, deps(mpChargeDate(start, 0)));
    await owner.query(`update tenant set status = 'PAST_DUE' where id = $1`, [h.tenantId]);
    return { h, row, start };
  }

  /** A cobrança de 28/03 é recusada e o Dono paga um Pix em abril, no dia `pixDay`. */
  async function pixPaidLate(tag: string, pixDay: number) {
    const { h, row, start } = await cardRefusedOn28March(tag, 'rejected');
    const pixAt = new Date(Date.UTC(2034, 3, pixDay, 15));
    const pix = await createSubscriptionCharge(
      h.headers,
      h.slug,
      { plan: 'POUSADA', billingCycle: 'MONTHLY' },
      deps(pixAt),
    );
    const { rows: pixRows } = await owner.query<{ provider_payment_id: string }>(
      `select provider_payment_id from subscription_payment where id = $1`,
      [pix.id],
    );
    mp.approve(pixRows[0]!.provider_payment_id);
    await expect(syncSubscriptionPayment(h.tenantId, pix.id, deps(pixAt))).resolves.toBe(
      'APPROVED',
    );
    const paidUntil = (await subscriptionOf(h.tenantId)).current_period_end!;
    expect(todayIn(TZ, paidUntil)).toBe(todayIn(TZ, addCalendarMonths(pixAt, 1, TZ)));
    return { h, row, start, paidUntil };
  }

  /** Cobra e credita a cobrança `k` do cartão; devolve o vencimento novo. */
  async function charge(h: Hotel, preapprovalId: string, start: Date, k: number) {
    const ap = mp.fakeChargePreapproval(preapprovalId, { outcome: 'approved' });
    await expect(
      syncAuthorizedPayment(h.tenantId, ap.id, deps(mpChargeDate(start, k))),
    ).resolves.toBe('APPROVED');
    const sub = await subscriptionOf(h.tenantId);
    expect(sub.status).toBe('ACTIVE');
    return sub.current_period_end!;
  }

  /** Dias do vencimento até a cobrança do MP que o renova (a última antes dele). */
  function alignment(start: Date, paidUntil: Date): number {
    const due = todayIn(TZ, paidUntil);
    let k = 0;
    while (todayIn(TZ, mpChargeDate(start, k + 1)) < due) k += 1;
    return diffDays(todayIn(TZ, mpChargeDate(start, k)), due);
  }

  it('(c) Pix pago em atraso no dia 15 e a cobrança do dia 28: credita 1 mês, até 15/06', async () => {
    const { h, row, start, paidUntil } = await pixPaidLate('late15', 15);
    expect(todayIn(TZ, paidUntil)).toBe('2034-05-15');

    // Começa em 15/05: o calendário dá 15/06, depois de 28/05 + 3 = 31/05. A regra antiga ia a
    // 01/07 (realinhava na recorrência seguinte, quase um mês de presente); a nova paga um ciclo e
    // a próxima cobrança (28/05) cai 18 dias antes do vencimento.
    const end = await charge(h, row.preapproval_id, start, 1);
    expect(todayIn(TZ, end)).toBe('2034-06-15');
    expect(alignment(start, end)).toBe(18);
  });

  it('recycling que passa em 05/04, depois do vencimento de 31/03: credita de agora, até 05/05', async () => {
    const { h, row, start } = await cardRefusedOn28March('recyclate', 'recycling');
    // O MP tenta de novo e passa em 05/04, com o hotel em atraso: como o Pix, conta de agora
    // (05/04 → 05/05), depois de 28/04 + 3 = 01/05. A regra antiga cobria os dias de atraso e
    // terminava em 01/05; a nova não devolve os dias de atraso, mas paga um ciclo inteiro.
    const ap = mp.fakeChargePreapproval(row.preapproval_id, { outcome: 'approved' });
    await expect(
      syncAuthorizedPayment(h.tenantId, ap.id, deps(new Date('2034-04-05T15:00:00.000Z'))),
    ).resolves.toBe('APPROVED');
    const late = (await subscriptionOf(h.tenantId)).current_period_end!;
    expect(todayIn(TZ, late)).toBe('2034-05-05');
    // A seguinte (28/04) paga mais um mês: 05/06 (antes ia a 31/05).
    const next = await charge(h, row.preapproval_id, start, 1);
    expect(todayIn(TZ, next)).toBe('2034-06-05');
    expect(alignment(start, next)).toBe(8);
  });

  it('(a) cobrança no dia da recorrência às 09:00Z (start_date às 15:00Z) depois de recusa e atraso: até R_next + 3', async () => {
    const { h, row } = await cardRefusedOn28March('rec0900', 'rejected');
    // 28/03 recusada; o hotel segue em atraso. A cobrança de 28/04 passa às 09:00Z (06:00 no
    // hotel), antes da hora do start_date. A regra antiga a tomava pela renovação de 31/03 e ia só a
    // 01/05 (3 dias); a nova conta de agora e vai a 28/05 + 3 = 31/05.
    const chargedAt = new Date('2034-04-28T09:00:00.000Z');
    const ap = mp.fakeChargePreapproval(row.preapproval_id, { outcome: 'approved' });
    await expect(syncAuthorizedPayment(h.tenantId, ap.id, deps(chargedAt))).resolves.toBe(
      'APPROVED',
    );
    const sub = await subscriptionOf(h.tenantId);
    expect(sub.status).toBe('ACTIVE');
    expect(sub.current_period_end).toEqual(new Date('2034-05-31T09:00:00.000Z'));
  });

  it('(e) Rio Branco: o MP processa a recorrência às 00:30 BRT (véspera no hotel) com o hotel em atraso: a seguinte cai antes do vencimento', async () => {
    const RB = 'America/Rio_Branco';
    // Vencimento 31/03 às 10:00 em Rio Branco (15:00Z): o start_date é 28/03 às 10:00 local.
    const dueAt = new Date('2034-03-31T15:00:00.000Z');
    const h = await hotel('rb0030');
    await owner.query(`update tenant set trial_ends_at = $2, timezone = $3 where id = $1`, [
      h.tenantId,
      dueAt,
      RB,
    ]);
    const before = new Date(dueAt.getTime() - 10 * DAY);
    await startCardSubscription(h.headers, h.slug, POUSADA_MENSAL, deps(before));
    const row = (await cardRows(h.tenantId))[0]!;
    mp.fakeAuthorizePreapproval(row.preapproval_id);
    await syncCardSubscription(h.tenantId, row.preapproval_id, deps(before));
    const refused = mp.fakeChargePreapproval(row.preapproval_id, { outcome: 'rejected' });
    await syncAuthorizedPayment(h.tenantId, refused.id, deps(new Date('2034-03-28T15:00:00.000Z')));
    await owner.query(`update tenant set status = 'PAST_DUE' where id = $1`, [h.tenantId]);

    // A de 28/04 passa às 00:30 BRT = 03:30Z = 27/04 22:30 no hotel; o sync roda às 03:31Z. Sem a
    // tolerância de 1 dia ela era tomada pela "anterior" a 28/04 e ia só a 27/05 22:31 (o
    // natural), antes da cobrança real de 28/05. Agora vai a 28/05 + 3 = 31/05, às 22:31 locais.
    const ap = mp.fakeChargePreapproval(row.preapproval_id, { outcome: 'approved' });
    await expect(
      syncAuthorizedPayment(h.tenantId, ap.id, deps(new Date('2034-04-28T03:31:00.000Z'))),
    ).resolves.toBe('APPROVED');
    const sub = await subscriptionOf(h.tenantId);
    expect(sub.status).toBe('ACTIVE');
    expect(sub.current_period_end).toEqual(new Date('2034-06-01T03:31:00.000Z'));
    expect(todayIn(RB, sub.current_period_end!)).toBe('2034-05-31');

    // A de 28/05 às 12:00Z (07:00 no hotel) chega com o hotel ainda em dia e renova.
    const nextAt = new Date('2034-05-28T12:00:00.000Z');
    expect(sub.current_period_end!.getTime()).toBeGreaterThan(nextAt.getTime());
    const ap2 = mp.fakeChargePreapproval(row.preapproval_id, { outcome: 'approved' });
    await expect(syncAuthorizedPayment(h.tenantId, ap2.id, deps(nextAt))).resolves.toBe('APPROVED');
    const after = await subscriptionOf(h.tenantId);
    expect(after.status).toBe('ACTIVE');
    // Começa em 31/05 22:31; o natural é 30/06 22:31 e 28/06 + 3 = 01/07 ganha por 1 dia.
    expect(todayIn(RB, after.current_period_end!)).toBe('2034-07-01');
  });

  it('(b) anual com Pix anual pago no atraso: a cobrança anual seguinte credita 1 ano, nunca 2', async () => {
    const POUSADA_ANUAL = { plan: 'POUSADA', cycle: 'YEARLY', payerEmail: 'dono@mp.com' } as const;
    const { h, row, start } = await cardRefusedOn28March('annualpix', 'rejected', POUSADA_ANUAL);
    // Pix anual pago em 05/04/2034: até 05/04/2035.
    const pixAt = new Date('2034-04-05T15:00:00.000Z');
    const pix = await createSubscriptionCharge(
      h.headers,
      h.slug,
      { plan: 'POUSADA', billingCycle: 'YEARLY' },
      deps(pixAt),
    );
    const { rows: pixRows } = await owner.query<{ provider_payment_id: string }>(
      `select provider_payment_id from subscription_payment where id = $1`,
      [pix.id],
    );
    mp.approve(pixRows[0]!.provider_payment_id);
    await expect(syncSubscriptionPayment(h.tenantId, pix.id, deps(pixAt))).resolves.toBe(
      'APPROVED',
    );
    expect(todayIn(TZ, (await subscriptionOf(h.tenantId)).current_period_end!)).toBe('2035-04-05');

    // A cobrança anual de 28/03/2035: de 05/04/2035 a 05/04/2036. A regra antiga ia a 31/03/2037.
    const ap = mp.fakeChargePreapproval(row.preapproval_id, { outcome: 'approved' });
    const chargedAt = mpChargeDate(start, 12);
    expect(todayIn(TZ, chargedAt)).toBe('2035-03-28');
    await expect(syncAuthorizedPayment(h.tenantId, ap.id, deps(chargedAt))).resolves.toBe(
      'APPROVED',
    );
    const sub = await subscriptionOf(h.tenantId);
    expect(sub.status).toBe('ACTIVE');
    expect(todayIn(TZ, sub.current_period_end!)).toBe('2036-04-05');
  });

  it.each([1, 10, 15, 20, 27])(
    '(c) Pix pago em atraso no dia %i de abril e 3 cobranças: cada uma paga 1 mês, folga estável',
    async (pixDay) => {
      const { h, row, start, paidUntil } = await pixPaidLate(`late${pixDay}`, pixDay);
      let due = paidUntil;
      const credited: number[] = [];
      const aligned: number[] = [];
      for (let k = 1; k <= 3; k += 1) {
        const chargedAt = mpChargeDate(start, k);
        // O cartão nunca cobra no vencimento ou depois dele.
        expect(diffDays(todayIn(TZ, chargedAt), todayIn(TZ, due))).toBeGreaterThanOrEqual(2);
        const next = await charge(h, row.preapproval_id, start, k);
        credited.push(diffDays(todayIn(TZ, due), todayIn(TZ, next)));
        aligned.push(alignment(start, next));
        due = next;
      }
      // Cada cobrança paga um mês pelo calendário (a regra antiga dava quase dois na primeira, para
      // realinhar). A folga até o vencimento fica no mínimo em 3 dias e não cresce: varia só com o
      // tamanho do mês.
      expect(
        credited.every((days) => days >= 28 && days <= 31),
        `dias: ${credited.join(', ')}`,
      ).toBe(true);
      expect(
        aligned.every((gap) => gap >= 3),
        `folgas: ${aligned.join(', ')}`,
      ).toBe(true);
      expect(Math.max(...aligned) - Math.min(...aligned)).toBeLessThanOrEqual(3);
    },
  );
});

describe('next_payment_date do MP (spec §5.1)', () => {
  const TZ = 'America/Sao_Paulo';

  async function nextPaymentAt(cardId: string): Promise<Date | null> {
    const { rows } = await owner.query<{ next_payment_at: Date | null }>(
      `select next_payment_at from card_preapproval where id = $1`,
      [cardId],
    );
    return rows[0]!.next_payment_at;
  }

  it('o sync grava o next_payment_date do MP e acompanha a mudança, sem contar como mudança', async () => {
    const h = await hotel('npd-sync');
    const row = await activate(h);
    const start = mp.preapprovals.get(row.preapproval_id)!.nextPaymentDate!;
    expect(await nextPaymentAt(row.id)).toEqual(start);

    const later = new Date(start.getTime() + 30 * DAY);
    mp.preapprovals.set(row.preapproval_id, {
      ...mp.preapprovals.get(row.preapproval_id)!,
      nextPaymentDate: later,
    });
    await expect(syncCardSubscription(h.tenantId, row.preapproval_id, deps())).resolves.toBe(
      'UNCHANGED',
    );
    expect(await nextPaymentAt(row.id)).toEqual(later);
  });

  /**
   * O caso do revisor: hotel em atraso cadastra o cartão em 10/03 às 14:00 (start_date "agora +
   * 10 min", 14:10) e o Dono só conclui o checkout em 15/03 às 10:00. O MP reancora as recorrências
   * no dia 15 🟡: cobra em 15/03 e diz `next_payment_date` = 15/04.
   */
  async function lateAuthorization(tag: string) {
    const created = new Date('2035-03-10T17:00:00.000Z'); // 14:00 em São Paulo
    const authorized = new Date('2035-03-15T13:00:00.000Z'); // 10:00
    const h = await hotel(tag);
    await owner.query(`update tenant set trial_ends_at = $2, status = 'PAST_DUE' where id = $1`, [
      h.tenantId,
      new Date('2035-03-01T15:00:00.000Z'),
    ]);
    await startCardSubscription(h.headers, h.slug, POUSADA_MENSAL, deps(created));
    const row = (await cardRows(h.tenantId))[0]!;
    const { rows } = await owner.query<{ start_date: Date }>(
      `select start_date from card_preapproval where id = $1`,
      [row.id],
    );
    expect(rows[0]!.start_date).toEqual(new Date('2035-03-10T17:10:00.000Z'));

    mp.fakeAuthorizePreapproval(row.preapproval_id, { nextPaymentDate: authorized });
    await syncCardSubscription(h.tenantId, row.preapproval_id, deps(authorized));
    expect(await nextPaymentAt(row.id)).toEqual(authorized);
    return { h, row, authorized };
  }

  it('PENDING de 10/03 autorizado em 15/03 e o MP em 15/04: fim ≥ 18/04 e a cobrança de 15/04 encontra o hotel ACTIVE', async () => {
    const { h, row } = await lateAuthorization('npd-late');
    const mpNext = new Date('2035-04-15T13:00:00.000Z');
    const ap = mp.fakeChargePreapproval(row.preapproval_id, {
      outcome: 'approved',
      nextPaymentDate: mpNext,
    });
    const creditedAt = new Date('2035-03-15T13:01:00.000Z');
    await expect(syncAuthorizedPayment(h.tenantId, ap.id, deps(creditedAt))).resolves.toBe(
      'APPROVED',
    );
    // Lido uma vez no crédito e gravado.
    expect(
      mp.callsTo('getPreapproval').filter((c) => c.args[0] === row.preapproval_id),
    ).not.toHaveLength(0);
    expect(await nextPaymentAt(row.id)).toEqual(mpNext);
    const sub = await subscriptionOf(h.tenantId);
    expect(sub.status).toBe('ACTIVE');
    // Pela regra calculada (R_next = 10/04) o fim seria 15/04 10:01, o dia da cobrança real.
    expect(sub.current_period_end).toEqual(new Date('2035-04-18T13:01:00.000Z'));
    expect(todayIn(TZ, sub.current_period_end!) >= '2035-04-18').toBe(true);

    // A cobrança de 15/04 sai às 11:00 (depois da hora da primeira) e encontra o hotel em dia.
    const secondAt = new Date('2035-04-15T14:00:00.000Z');
    const { rows } = await owner.query<{ trial_ends_at: Date }>(
      `select trial_ends_at from tenant where id = $1`,
      [h.tenantId],
    );
    expect(
      subscriptionState(
        secondAt,
        { trialEndsAt: rows[0]!.trial_ends_at, currentPeriodEnd: sub.current_period_end },
        TZ,
      ),
    ).toBe('ACTIVE');
    const ap2 = mp.fakeChargePreapproval(row.preapproval_id, {
      outcome: 'approved',
      nextPaymentDate: new Date('2035-05-15T13:00:00.000Z'),
    });
    await expect(syncAuthorizedPayment(h.tenantId, ap2.id, deps(secondAt))).resolves.toBe(
      'APPROVED',
    );
    const after = await subscriptionOf(h.tenantId);
    expect(after.status).toBe('ACTIVE');
    // Mais um mês, com a mesma folga de 3 dias até a cobrança de 15/05.
    expect(todayIn(TZ, after.current_period_end!)).toBe('2035-05-18');
  });

  it('falha ao ler o preapproval no crédito: credita assim mesmo, com o next_payment_at gravado', async () => {
    const { h, row } = await lateAuthorization('npd-fail');
    // O último sync gravou 15/04 (a data vem do webhook do preapproval depois da cobrança).
    mp.preapprovals.set(row.preapproval_id, {
      ...mp.preapprovals.get(row.preapproval_id)!,
      nextPaymentDate: new Date('2035-04-15T13:00:00.000Z'),
    });
    await syncCardSubscription(h.tenantId, row.preapproval_id, deps());
    const ap = mp.fakeChargePreapproval(row.preapproval_id, { outcome: 'approved' });
    const get = mp.getPreapproval.bind(mp);
    mp.getPreapproval = async () => {
      throw new MpError('UNAVAILABLE', 503, 'Falha simulada');
    };
    try {
      await expect(
        syncAuthorizedPayment(h.tenantId, ap.id, deps(new Date('2035-03-15T13:01:00.000Z'))),
      ).resolves.toBe('APPROVED');
    } finally {
      mp.getPreapproval = get;
    }
    expect((await subscriptionOf(h.tenantId)).current_period_end).toEqual(
      new Date('2035-04-18T13:01:00.000Z'),
    );
  });

  it('falha ao ler o preapproval e nada gravado de plausível: credita pela regra calculada', async () => {
    const { h, row } = await lateAuthorization('npd-none');
    const ap = mp.fakeChargePreapproval(row.preapproval_id, { outcome: 'approved' });
    const get = mp.getPreapproval.bind(mp);
    mp.getPreapproval = async () => {
      throw new MpError('UNAVAILABLE', 503, 'Falha simulada');
    };
    try {
      await expect(
        syncAuthorizedPayment(h.tenantId, ap.id, deps(new Date('2035-03-15T13:01:00.000Z'))),
      ).resolves.toBe('APPROVED');
    } finally {
      mp.getPreapproval = get;
    }
    // O gravado é o da autorização (15/03, o próprio dia): ignorado. Natural = 15/04 10:01.
    const sub = await subscriptionOf(h.tenantId);
    expect(sub.status).toBe('ACTIVE');
    expect(sub.current_period_end).toEqual(new Date('2035-04-15T13:01:00.000Z'));
  });

  async function cardPeriodEnds(tenantId: string) {
    const { rows } = await owner.query<{ period_end: Date | null }>(
      `select period_end from subscription_payment
        where tenant_id = $1 and method = 'CARD_MP' order by created_at, id`,
      [tenantId],
    );
    return rows.map((r) => r.period_end);
  }

  /**
   * O MP só atualiza o `next_payment_date` minutos depois da cobrança: no crédito ele ainda devolve
   * o valor velho (`stale`), descartado, e o fim fica no dia da cobrança seguinte. O sync seguinte
   * (webhook do preapproval ou varredura) lê 15/04 e estende o fim até 18/04.
   */
  async function lateUpdate(tag: string, stale: 'authorized' | 'start_date') {
    const created = new Date('2035-03-10T17:00:00.000Z');
    const authorized = new Date('2035-03-15T13:00:00.000Z');
    const h = await hotel(tag);
    await owner.query(`update tenant set trial_ends_at = $2, status = 'PAST_DUE' where id = $1`, [
      h.tenantId,
      new Date('2035-03-01T15:00:00.000Z'),
    ]);
    await startCardSubscription(h.headers, h.slug, POUSADA_MENSAL, deps(created));
    const row = (await cardRows(h.tenantId))[0]!;
    mp.fakeAuthorizePreapproval(
      row.preapproval_id,
      stale === 'authorized' ? { nextPaymentDate: authorized } : {},
    );
    await syncCardSubscription(h.tenantId, row.preapproval_id, deps(authorized));
    // Cobrado na hora, sem mudar o next_payment_date ainda.
    const ap = mp.fakeChargePreapproval(row.preapproval_id, { outcome: 'approved' });
    await expect(
      syncAuthorizedPayment(h.tenantId, ap.id, deps(new Date('2035-03-15T13:01:00.000Z'))),
    ).resolves.toBe('APPROVED');
    // Sem o dado do MP: o fim cai na hora do crédito do dia da cobrança seguinte.
    expect((await subscriptionOf(h.tenantId)).current_period_end).toEqual(
      new Date('2035-04-15T13:01:00.000Z'),
    );
    return { h, row };
  }

  function setMpNext(preapprovalId: string, nextPaymentDate: Date | null) {
    mp.preapprovals.set(preapprovalId, {
      ...mp.preapprovals.get(preapprovalId)!,
      nextPaymentDate,
    });
  }

  for (const stale of ['authorized', 'start_date'] as const) {
    it(`MP atualiza o next_payment_date só depois do crédito (velho = ${stale}): o sync seguinte estende o fim até 18/04`, async () => {
      const { h, row } = await lateUpdate(
        stale === 'authorized' ? 'npd-lag-auth' : 'npd-lag-start',
        stale,
      );
      setMpNext(row.preapproval_id, new Date('2035-04-15T13:00:00.000Z'));
      await syncCardSubscription(
        h.tenantId,
        row.preapproval_id,
        deps(new Date('2035-03-15T13:20:00.000Z')),
      );
      const sub = await subscriptionOf(h.tenantId);
      expect(sub.status).toBe('ACTIVE');
      expect(sub.current_period_end).toEqual(new Date('2035-04-18T13:01:00.000Z'));
      expect(await cardPeriodEnds(h.tenantId)).toEqual([new Date('2035-04-18T13:01:00.000Z')]);
      const ext = await audits(h.tenantId, 'subscription.card_period_extended');
      expect(ext).toHaveLength(1);
      expect(ext[0]!.metadata).toMatchObject({
        from: '2035-04-15T13:01:00.000Z',
        to: '2035-04-18T13:01:00.000Z',
        nextPaymentAt: '2035-04-15T13:00:00.000Z',
      });

      // Idempotente: o mesmo dado de novo não estende nem audita outra vez.
      await syncCardSubscription(h.tenantId, row.preapproval_id, deps());
      expect(await audits(h.tenantId, 'subscription.card_period_extended')).toHaveLength(1);

      // A cobrança de 15/04 sai às 11:00 e encontra o hotel em dia; a seguinte (MP já em 15/05)
      // paga mais um mês com a mesma folga.
      const ap2 = mp.fakeChargePreapproval(row.preapproval_id, {
        outcome: 'approved',
        nextPaymentDate: new Date('2035-05-15T13:00:00.000Z'),
      });
      await expect(
        syncAuthorizedPayment(h.tenantId, ap2.id, deps(new Date('2035-04-15T14:00:00.000Z'))),
      ).resolves.toBe('APPROVED');
      const after = await subscriptionOf(h.tenantId);
      expect(after.status).toBe('ACTIVE');
      expect(todayIn(TZ, after.current_period_end!)).toBe('2035-05-18');
    });
  }

  it('MP atualiza depois e o hotel já ficou em atraso no dia da cobrança: o sync estende e volta a ACTIVE', async () => {
    const { h, row } = await lateUpdate('npd-lag-pastdue', 'authorized');
    // O job diário marcou o atraso: a cobrança de 15/04 ainda não saiu às 12:00.
    await owner.query(`update tenant set status = 'PAST_DUE' where id = $1`, [h.tenantId]);
    setMpNext(row.preapproval_id, new Date('2035-04-15T13:00:00.000Z'));
    await syncCardSubscription(
      h.tenantId,
      row.preapproval_id,
      deps(new Date('2035-04-15T15:00:00.000Z')),
    );
    const sub = await subscriptionOf(h.tenantId);
    expect(sub.current_period_end).toEqual(new Date('2035-04-18T13:01:00.000Z'));
    expect(sub.status).toBe('ACTIVE');
    const changes = await audits(h.tenantId, 'subscription.status_changed');
    expect(changes.at(-1)?.metadata).toMatchObject({ from: 'PAST_DUE', to: 'ACTIVE' });
  });

  it('next_payment_date implausível (além de aprovação + 1 ciclo + 7 dias) no sync: o fim não muda', async () => {
    const { h, row } = await lateUpdate('npd-lag-absurd', 'authorized');
    setMpNext(row.preapproval_id, new Date('2035-04-23T13:00:00.000Z'));
    await syncCardSubscription(h.tenantId, row.preapproval_id, deps());
    expect((await subscriptionOf(h.tenantId)).current_period_end).toEqual(
      new Date('2035-04-15T13:01:00.000Z'),
    );
    expect(await audits(h.tenantId, 'subscription.card_period_extended')).toHaveLength(0);
    // No limite (22/04 = 15/04 + 7) vale, com o fim em 25/04: o presente máximo de 10 dias.
    setMpNext(row.preapproval_id, new Date('2035-04-22T13:00:00.000Z'));
    await syncCardSubscription(h.tenantId, row.preapproval_id, deps());
    expect(todayIn(TZ, (await subscriptionOf(h.tenantId)).current_period_end!)).toBe('2035-04-25');
  });

  it('um Pix creditado depois da cobrança do cartão: o sync não mexe no fim', async () => {
    const { h, row } = await lateUpdate('npd-lag-pix', 'authorized');
    // Um crédito posterior (Pix ou confirmação manual) já levou o vencimento além.
    const pushed = new Date('2035-05-15T13:01:00.000Z');
    await owner.query(`update subscription set current_period_end = $2 where tenant_id = $1`, [
      h.tenantId,
      pushed,
    ]);
    setMpNext(row.preapproval_id, new Date('2035-04-15T13:00:00.000Z'));
    await syncCardSubscription(h.tenantId, row.preapproval_id, deps());
    expect((await subscriptionOf(h.tenantId)).current_period_end).toEqual(pushed);
    expect(await cardPeriodEnds(h.tenantId)).toEqual([new Date('2035-04-15T13:01:00.000Z')]);
    expect(await audits(h.tenantId, 'subscription.card_period_extended')).toHaveLength(0);
  });

  it('cobrança do cartão estornada: o sync não estende o fim', async () => {
    const { h, row } = await lateUpdate('npd-lag-reversed', 'authorized');
    await owner.query(
      `update subscription_payment set reversed_at = now(), reversal_status = 'refunded'
        where tenant_id = $1 and method = 'CARD_MP'`,
      [h.tenantId],
    );
    setMpNext(row.preapproval_id, new Date('2035-04-15T13:00:00.000Z'));
    await syncCardSubscription(h.tenantId, row.preapproval_id, deps());
    expect((await subscriptionOf(h.tenantId)).current_period_end).toEqual(
      new Date('2035-04-15T13:01:00.000Z'),
    );
    expect(await audits(h.tenantId, 'subscription.card_period_extended')).toHaveLength(0);
  });
});

describe('syncCardPaymentReversal', () => {
  it('estorno → reversed_at e audit; período intocado', async () => {
    const h = await hotel('refund');
    const row = await activate(h);
    const ap = mp.fakeChargePreapproval(row.preapproval_id, { outcome: 'approved' });
    await syncAuthorizedPayment(h.tenantId, ap.id, deps());
    const end = (await subscriptionOf(h.tenantId)).current_period_end;
    const payment = (await cardPayments(h.tenantId))[0]!;

    // Ainda aprovado no MP: nada a fazer.
    await expect(syncCardPaymentReversal(h.tenantId, payment.id, deps())).resolves.toBe('NOOP');

    mp.fakeRefundCardPayment(ap.paymentId!, 'refunded');
    await expect(syncCardPaymentReversal(h.tenantId, payment.id, deps())).resolves.toBe('REVERSED');
    await expect(syncCardPaymentReversal(h.tenantId, payment.id, deps())).resolves.toBe('NOOP');
    const after = (await cardPayments(h.tenantId))[0]!;
    expect(after.reversal_status).toBe('refunded');
    expect(after.reversed_at).toEqual(NOW);
    expect(after.status).toBe('APPROVED');
    expect((await subscriptionOf(h.tenantId)).current_period_end).toEqual(end);
    const reversed = await audits(h.tenantId, 'subscription.card_payment_reversed');
    expect(reversed).toHaveLength(1);
    expect(reversed[0]!.metadata).toMatchObject({ alert: true, status: 'refunded' });
  });

  it('mediação resolvida a favor (in_mediation → approved) → colunas limpas e alerta', async () => {
    const h = await hotel('mediation');
    const row = await activate(h);
    const ap = mp.fakeChargePreapproval(row.preapproval_id, { outcome: 'approved' });
    await syncAuthorizedPayment(h.tenantId, ap.id, deps());
    const payment = (await cardPayments(h.tenantId))[0]!;

    const approved = mp.payments.get(ap.paymentId!)!;
    mp.fakeRefundCardPayment(ap.paymentId!, 'in_mediation');
    await expect(syncCardPaymentReversal(h.tenantId, payment.id, deps())).resolves.toBe('REVERSED');
    expect((await cardPayments(h.tenantId))[0]!.reversal_status).toBe('in_mediation');

    mp.payments.set(ap.paymentId!, { ...approved, status: 'approved' });
    await expect(syncCardPaymentReversal(h.tenantId, payment.id, deps())).resolves.toBe('RESOLVED');
    await expect(syncCardPaymentReversal(h.tenantId, payment.id, deps())).resolves.toBe('NOOP');
    const after = (await cardPayments(h.tenantId))[0]!;
    expect(after).toMatchObject({ reversal_status: null, reversed_at: null, status: 'APPROVED' });
    const resolved = await audits(h.tenantId, 'subscription.card_payment_reversal_resolved');
    expect(resolved).toHaveLength(1);
    expect(resolved[0]!.metadata).toMatchObject({ alert: true, previous: 'in_mediation' });
  });

  it('linha que não é do cartão, ou NOT_FOUND no MP → IGNORED', async () => {
    const h = await hotel('revign');
    const pix = await createSubscriptionCharge(
      h.headers,
      h.slug,
      { plan: 'POUSADA', billingCycle: 'MONTHLY' },
      deps(),
    );
    await expect(syncCardPaymentReversal(h.tenantId, pix.id, deps())).resolves.toBe('IGNORED');

    const row = await activate(h);
    const ap = mp.fakeChargePreapproval(row.preapproval_id, { outcome: 'approved' });
    await syncAuthorizedPayment(h.tenantId, ap.id, deps());
    const payment = (await cardPayments(h.tenantId))[0]!;
    mp.payments.delete(ap.paymentId!);
    await expect(syncCardPaymentReversal(h.tenantId, payment.id, deps())).resolves.toBe('IGNORED');
    expect((await cardPayments(h.tenantId))[0]!.reversed_at).toBeNull();
  });
});

describe('cobrança em dobro', () => {
  /**
   * Com o cartão AUTHORIZED e o hotel em dia o Pix é recusado: ele nasce num atraso e o status
   * volta ao de antes (o que a aprovação compara é o status na hora de aprovar).
   */
  async function pixGeneratedWhileLate(h: Hotel) {
    const before = (await subscriptionOf(h.tenantId)).status;
    await owner.query(`update tenant set status = 'PAST_DUE' where id = $1`, [h.tenantId]);
    const pix = await createSubscriptionCharge(
      h.headers,
      h.slug,
      { plan: 'POUSADA', billingCycle: 'MONTHLY' },
      deps(),
    );
    await owner.query(`update tenant set status = $2::tenant_status where id = $1`, [
      h.tenantId,
      before,
    ]);
    return pix;
  }

  it('Pix aprovado com cartão AUTHORIZED depois de uma cobrança recycling → double_charge_possible', async () => {
    const h = await hotel('double');
    const row = await activate(h);
    const ap = mp.fakeChargePreapproval(row.preapproval_id, { outcome: 'recycling' });
    await syncAuthorizedPayment(h.tenantId, ap.id, deps());

    const pix = await pixGeneratedWhileLate(h);
    const { rows } = await owner.query<{ provider_payment_id: string }>(
      `select provider_payment_id from subscription_payment where id = $1`,
      [pix.id],
    );
    mp.approve(rows[0]!.provider_payment_id);
    await expect(syncSubscriptionPayment(h.tenantId, pix.id, deps())).resolves.toBe('APPROVED');

    const double = await audits(h.tenantId, 'subscription.double_charge_possible');
    expect(double).toHaveLength(1);
    expect(double[0]!.entity_id).toBe(pix.id);
    expect(double[0]!.metadata).toMatchObject({ alert: true, reason: 'card_failed' });
  });

  it('Pix aprovado com cartão AUTHORIZED e o hotel em dia, sem falha do cartão → sem alerta', async () => {
    const h = await hotel('nodouble');
    const row = await activate(h);
    // Uma falha antiga, já superada por uma cobrança aprovada.
    const failed = mp.fakeChargePreapproval(row.preapproval_id, { outcome: 'rejected' });
    await syncAuthorizedPayment(h.tenantId, failed.id, deps());
    const ok = mp.fakeChargePreapproval(row.preapproval_id, { outcome: 'approved' });
    await syncAuthorizedPayment(h.tenantId, ok.id, deps());

    const pix = await pixGeneratedWhileLate(h);
    const { rows } = await owner.query<{ provider_payment_id: string }>(
      `select provider_payment_id from subscription_payment where id = $1`,
      [pix.id],
    );
    mp.approve(rows[0]!.provider_payment_id);
    await syncSubscriptionPayment(h.tenantId, pix.id, deps());
    expect(await audits(h.tenantId, 'subscription.double_charge_possible')).toHaveLength(0);
  });

  it('cartão aprovado depois do Pix gerado no atraso → Pix encerrado aqui e no MP', async () => {
    const h = await hotel('cardafterpix');
    const row = await activate(h);
    const failed = mp.fakeChargePreapproval(row.preapproval_id, { outcome: 'recycling' });
    await syncAuthorizedPayment(h.tenantId, failed.id, deps());
    await owner.query(`update tenant set status = 'PAST_DUE' where id = $1`, [h.tenantId]);
    const pix = await createSubscriptionCharge(
      h.headers,
      h.slug,
      { plan: 'POUSADA', billingCycle: 'MONTHLY' },
      deps(),
    );
    const { rows } = await owner.query<{ provider_payment_id: string }>(
      `select provider_payment_id from subscription_payment where id = $1`,
      [pix.id],
    );
    const providerPixId = rows[0]!.provider_payment_id;

    // O MP tenta de novo e o cartão passa.
    const ok = mp.fakeChargePreapproval(row.preapproval_id, { outcome: 'approved' });
    await expect(syncAuthorizedPayment(h.tenantId, ok.id, deps())).resolves.toBe('APPROVED');

    const { rows: after } = await owner.query<{ status: string }>(
      `select status::text from subscription_payment where id = $1`,
      [pix.id],
    );
    expect(after[0]!.status).toBe('CANCELLED');
    expect(mp.callsTo('cancelPayment').map((c) => c.args[0])).toContain(providerPixId);
    expect(
      (await audits(h.tenantId, 'subscription.pix_cancelled')).map((a) => [
        a.entity_id,
        a.metadata,
      ]),
    ).toContainEqual([pix.id, { reason: 'card_paid' }]);

    // Se o QR ainda for pago, entra como pagamento tardio, com alerta para o admin.
    mp.approve(providerPixId);
    await syncSubscriptionPayment(h.tenantId, pix.id, deps());
    expect(await audits(h.tenantId, 'subscription.late_payment')).toHaveLength(1);
  });

  it('falha ao cancelar o Pix no MP não desfaz o crédito do cartão', async () => {
    const h = await hotel('pixcancelfail');
    const row = await activate(h);
    await owner.query(`update tenant set status = 'PAST_DUE' where id = $1`, [h.tenantId]);
    const pix = await createSubscriptionCharge(
      h.headers,
      h.slug,
      { plan: 'POUSADA', billingCycle: 'MONTHLY' },
      deps(),
    );
    const ok = mp.fakeChargePreapproval(row.preapproval_id, { outcome: 'approved' });
    const cancel = mp.cancelPayment.bind(mp);
    mp.cancelPayment = () => Promise.reject(new Error('MP fora'));
    await expect(syncAuthorizedPayment(h.tenantId, ok.id, deps())).resolves.toBe('APPROVED');
    mp.cancelPayment = cancel;
    expect(await cardPayments(h.tenantId)).toHaveLength(1);
    const { rows } = await owner.query<{ status: string }>(
      `select status::text from subscription_payment where id = $1`,
      [pix.id],
    );
    expect(rows[0]!.status).toBe('CANCELLED');
  });

  it('Pix aprovado com cartão AUTHORIZED e o hotel PAST_DUE → double_charge_possible', async () => {
    const h = await hotel('pastdue');
    await activate(h);
    await owner.query(`update tenant set status = 'PAST_DUE' where id = $1`, [h.tenantId]);
    const pix = await createSubscriptionCharge(
      h.headers,
      h.slug,
      { plan: 'POUSADA', billingCycle: 'MONTHLY' },
      deps(),
    );
    const { rows } = await owner.query<{ provider_payment_id: string }>(
      `select provider_payment_id from subscription_payment where id = $1`,
      [pix.id],
    );
    mp.approve(rows[0]!.provider_payment_id);
    await syncSubscriptionPayment(h.tenantId, pix.id, deps());
    const double = await audits(h.tenantId, 'subscription.double_charge_possible');
    expect(double).toHaveLength(1);
    expect(double[0]!.metadata).toMatchObject({ alert: true, reason: 'overdue' });
  });
});
