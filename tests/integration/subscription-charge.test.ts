import { randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Antes do primeiro `sealSecret`: o documento é cifrado com esta chave.
process.env.PAYMENTS_ENCRYPTION_KEY = randomBytes(32).toString('base64');

import { RoomLimitError } from '@/modules/billing/gates';
import {
  BillingDocumentMissingError,
  createSubscriptionCharge,
  InvalidBillingDocumentError,
  OwnerNotFoundError,
  PlatformPaymentsUnavailableError,
  saveBillingDocument,
} from '@/modules/billing/subscription';
import {
  addCalendarMonths,
  approveSubscriptionPayment,
  SUBSCRIPTION_SWEEP_WINDOW_MS,
  sweepSubscriptionPayments,
  syncSubscriptionPayment,
} from '@/modules/billing/subscription-sync';
import { setPlatformMpForTests, type PlatformMp } from '@/modules/billing/platform-mp';
import { FakeMp } from '@/modules/payments/mp/fake-client';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { ForbiddenError } from '@/server/auth/errors';
import { db } from '@/server/db/client';
import type { OwnerQuery } from '@/server/db/owner';
import { withTenant } from '@/server/db/tenant';
import { openSecret } from '@/server/security/secrets';
import { runPaymentsSweep } from '@/worker/jobs/payments-sweep';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner, createRoomTypeAsOwner } from '../setup/factories';

const PASSWORD = 'senha-super-segura';
const NOW = new Date('2034-03-10T15:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const CNPJ = '11.222.333/0001-81';
const CNPJ_DIGITS = '11222333000181';
const CPF_DIGITS = '52998224725';

let owner: pg.Client;
let mp: FakeMp;
let platform: PlatformMp;

interface Hotel {
  tenantId: string;
  slug: string;
  headers: Headers;
  email: string;
}

async function hotel(tag: string, opts: { document?: boolean } = {}): Promise<Hotel> {
  const suffix = `sub-${tag}-${randomUUID().slice(0, 6)}`;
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
  // O teste termina 20 dias depois de NOW.
  await owner.query(`update tenant set trial_ends_at = $2 where id = $1`, [
    reg.tenantId,
    new Date(NOW.getTime() + 20 * DAY),
  ]);
  const headers = await signInHeaders(email, PASSWORD);
  if (opts.document ?? true) await saveBillingDocument(headers, slug, { document: CNPJ });
  return { tenantId: reg.tenantId, slug, headers, email };
}

const deps = (now = NOW) => ({ now: () => now, platform });

async function paymentsOf(tenantId: string) {
  const { rows } = await owner.query<{
    id: string;
    status: string;
    amount: number;
    plan: string;
    billing_cycle: string;
    provider_payment_id: string | null;
    period_start: Date | null;
    period_end: Date | null;
  }>(
    `select id, status::text, amount, plan::text, billing_cycle::text, provider_payment_id,
            period_start, period_end
       from subscription_payment where tenant_id = $1 order by created_at, id`,
    [tenantId],
  );
  return rows;
}

async function stateOf(tenantId: string) {
  const { rows } = await owner.query<{
    status: string;
    current_period_end: Date | null;
    plan: string;
    billing_cycle: string;
  }>(
    `select t.status::text, s.current_period_end, s.plan::text, s.billing_cycle::text
       from tenant t join subscription s on s.tenant_id = t.id where t.id = $1`,
    [tenantId],
  );
  return rows[0]!;
}

function only(...tenantIds: string[]): OwnerQuery {
  // Só as cobranças dos hotéis do teste (os outros arquivos rodam no mesmo banco).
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

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

beforeEach(() => {
  // Faixa de ids própria: o id do MP da assinatura é único no banco inteiro.
  mp = new FakeMp({ idBase: 1_000_000_000 + Math.floor(Math.random() * 1_000_000_000) });
  platform = { client: mp, accessToken: 'AT-PLATAFORMA' };
});

afterAll(async () => {
  await owner.end();
  await db.$disconnect();
});

describe('documento do responsável pela cobrança', () => {
  it('a cobrança sem documento é recusada', async () => {
    const h = await hotel('nodoc', { document: false });
    await expect(
      createSubscriptionCharge(
        h.headers,
        h.slug,
        { plan: 'POUSADA', billingCycle: 'MONTHLY' },
        deps(),
      ),
    ).rejects.toBeInstanceOf(BillingDocumentMissingError);
    expect(await paymentsOf(h.tenantId)).toHaveLength(0);
    expect(mp.callsTo('createPix')).toHaveLength(0);
  });

  it('o documento com dígitos errados é recusado', async () => {
    const h = await hotel('baddoc', { document: false });
    for (const document of ['11.222.333/0001-80', '529.982.247-24', '123', '']) {
      await expect(saveBillingDocument(h.headers, h.slug, { document })).rejects.toBeInstanceOf(
        InvalidBillingDocumentError,
      );
    }
    const { rows } = await owner.query(
      'select billing_document_enc from subscription where tenant_id = $1',
      [h.tenantId],
    );
    expect(rows[0]!.billing_document_enc).toBeNull();
  });

  it('o CNPJ válido é aceito e fica cifrado no banco; o CPF também serve', async () => {
    const h = await hotel('cnpj');
    const { rows } = await owner.query<{ enc: string; type: string }>(
      `select billing_document_enc as enc, billing_document_type::text as type
         from subscription where tenant_id = $1`,
      [h.tenantId],
    );
    expect(rows[0]!.type).toBe('CNPJ');
    expect(rows[0]!.enc).not.toContain(CNPJ_DIGITS);
    expect(openSecret(rows[0]!.enc)).toBe(CNPJ_DIGITS);

    await expect(
      saveBillingDocument(h.headers, h.slug, { document: '529.982.247-25' }),
    ).resolves.toEqual({ documentType: 'CPF' });
  });

  it('só o Dono guarda o documento e gera a cobrança', async () => {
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
    await expect(saveBillingDocument(manager, h.slug, { document: CNPJ })).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    await expect(
      createSubscriptionCharge(
        manager,
        h.slug,
        { plan: 'POUSADA', billingCycle: 'MONTHLY' },
        deps(),
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe('createSubscriptionCharge', () => {
  it('recusa com erro específico se o usuário sumir após a autorização', async () => {
    const h = await hotel('owner-missing');
    const user = vi.spyOn(db.user, 'findUnique').mockResolvedValueOnce(null);
    try {
      await expect(
        createSubscriptionCharge(
          h.headers,
          h.slug,
          { plan: 'POUSADA', billingCycle: 'MONTHLY' },
          deps(),
        ),
      ).rejects.toBeInstanceOf(OwnerNotFoundError);
    } finally {
      user.mockRestore();
    }
    expect(await paymentsOf(h.tenantId)).toHaveLength(0);
    expect(mp.callsTo('createPix')).toHaveLength(0);
  });

  it('cria o PENDING de 19900; repetida devolve o mesmo; outro plano cancela o antigo', async () => {
    const h = await hotel('charge');
    const first = await createSubscriptionCharge(
      h.headers,
      h.slug,
      { plan: 'POUSADA', billingCycle: 'MONTHLY' },
      deps(),
    );
    expect(first).toMatchObject({ amount: 19900, status: 'PENDING' });
    expect(first.qrCode).toBeTruthy();
    expect(first.expiresAt?.getTime()).toBe(NOW.getTime() + DAY);

    const pix = mp.callsTo('createPix')[0]!;
    expect(pix.accessToken).toBe('AT-PLATAFORMA');
    expect(pix.args[0]).toMatchObject({
      idempotencyKey: first.id,
      externalReference: first.id,
      amountCents: 19900,
      // APP_URL local nos testes: o MP não alcança esta máquina.
      notificationUrl: null,
      payer: {
        email: h.email,
        firstName: 'Maria',
        lastName: 'Souza Lima',
        documentType: 'CNPJ',
        document: CNPJ_DIGITS,
      },
    });

    const again = await createSubscriptionCharge(
      h.headers,
      h.slug,
      { plan: 'POUSADA', billingCycle: 'MONTHLY' },
      deps(),
    );
    expect(again.id).toBe(first.id);
    expect(mp.callsTo('createPix')).toHaveLength(1);

    const yearly = await createSubscriptionCharge(
      h.headers,
      h.slug,
      { plan: 'HOTEL', billingCycle: 'YEARLY' },
      deps(),
    );
    expect(yearly.id).not.toBe(first.id);
    expect(yearly.amount).toBe(349000);
    const rows = await paymentsOf(h.tenantId);
    expect(rows.map((r) => [r.id, r.status])).toEqual([
      [first.id, 'CANCELLED'],
      [yearly.id, 'PENDING'],
    ]);
    const cancelled = mp.callsTo('cancelPayment');
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]!.args[0]).toBe(rows[0]!.provider_payment_id);
  });

  it('com o PENDING vencido, gera outro', async () => {
    const h = await hotel('venc');
    const first = await createSubscriptionCharge(
      h.headers,
      h.slug,
      { plan: 'POUSADA', billingCycle: 'MONTHLY' },
      deps(),
    );
    const later = await createSubscriptionCharge(
      h.headers,
      h.slug,
      { plan: 'POUSADA', billingCycle: 'MONTHLY' },
      deps(new Date(NOW.getTime() + 2 * DAY)),
    );
    expect(later.id).not.toBe(first.id);
    expect((await paymentsOf(h.tenantId)).map((r) => r.status)).toEqual(['CANCELLED', 'PENDING']);
  });

  it('fundador paga metade', async () => {
    const h = await hotel('fund');
    await owner.query('update subscription set founder_discount = true where tenant_id = $1', [
      h.tenantId,
    ]);
    const charge = await createSubscriptionCharge(
      h.headers,
      h.slug,
      { plan: 'ESSENCIAL', billingCycle: 'MONTHLY' },
      deps(),
    );
    expect(charge.amount).toBe(4950);
  });

  it('plano menor que os quartos ativos (com a tolerância) é recusado em todo status, teste incluído', async () => {
    const h = await hotel('lim');
    const type = await createRoomTypeAsOwner(owner, h.tenantId);
    for (let i = 0; i < 13; i++) {
      await createRoomAsOwner(owner, h.tenantId, type.id, { name: `Q${i}` });
    }
    const essencial = { plan: 'ESSENCIAL', billingCycle: 'MONTHLY' } as const;
    for (const status of ['TRIAL', 'ACTIVE', 'PAST_DUE', 'RESTRICTED']) {
      await owner.query(`update tenant set status = $2::tenant_status where id = $1`, [
        h.tenantId,
        status,
      ]);
      const error = await createSubscriptionCharge(h.headers, h.slug, essencial, deps()).catch(
        (e: unknown) => e,
      );
      expect(error, status).toBeInstanceOf(RoomLimitError);
      expect((error as RoomLimitError).limit).toBe(12);
      expect((error as RoomLimitError).message).toBe(
        'Este plano permite até 12 quartos. Escolha um plano maior ou desative quartos excedentes.',
      );
    }
    expect(await paymentsOf(h.tenantId)).toHaveLength(0);
    expect(mp.callsTo('createPix')).toHaveLength(0);

    // O plano que cabe passa, também no teste.
    await owner.query(`update tenant set status = 'TRIAL' where id = $1`, [h.tenantId]);
    await expect(
      createSubscriptionCharge(
        h.headers,
        h.slug,
        { plan: 'POUSADA', billingCycle: 'MONTHLY' },
        deps(),
      ),
    ).resolves.toHaveProperty('status', 'PENDING');
  });

  it('no limite da tolerância (plano + 2 quartos) a cobrança passa no teste', async () => {
    const h = await hotel('tol');
    const type = await createRoomTypeAsOwner(owner, h.tenantId);
    for (let i = 0; i < 12; i++) {
      await createRoomAsOwner(owner, h.tenantId, type.id, { name: `Q${i}` });
    }
    await expect(
      createSubscriptionCharge(
        h.headers,
        h.slug,
        { plan: 'ESSENCIAL', billingCycle: 'MONTHLY' },
        deps(),
      ),
    ).resolves.toHaveProperty('status', 'PENDING');
  });

  it('sem token e sem falso → PlatformPaymentsUnavailableError', async () => {
    const h = await hotel('semmp');
    await expect(
      createSubscriptionCharge(
        h.headers,
        h.slug,
        { plan: 'POUSADA', billingCycle: 'MONTHLY' },
        { now: () => NOW, platform: null },
      ),
    ).rejects.toBeInstanceOf(PlatformPaymentsUnavailableError);
  });
});

describe('aprovação', () => {
  async function charged(tag: string) {
    const h = await hotel(tag);
    const charge = await createSubscriptionCharge(
      h.headers,
      h.slug,
      { plan: 'POUSADA', billingCycle: 'MONTHLY' },
      deps(),
    );
    const mpId = (await paymentsOf(h.tenantId))[0]!.provider_payment_id!;
    return { ...h, charge, mpId };
  }

  it('pagar no TRIAL 20 dias antes do fim: período começa no fim do teste (D7)', async () => {
    const h = await charged('trial');
    mp.approve(h.mpId);
    expect(await syncSubscriptionPayment(h.tenantId, h.charge.id, deps())).toBe('APPROVED');

    const trialEnd = new Date(NOW.getTime() + 20 * DAY);
    const [row] = await paymentsOf(h.tenantId);
    expect(row).toMatchObject({ status: 'APPROVED' });
    expect(row!.period_start!.getTime()).toBe(trialEnd.getTime());
    expect(row!.period_end!.getTime()).toBe(addCalendarMonths(trialEnd, 1).getTime());
    const state = await stateOf(h.tenantId);
    expect(state.status).toBe('ACTIVE');
    expect(state.current_period_end!.getTime()).toBe(row!.period_end!.getTime());
  });

  it('repetida devolve ALREADY e o período não estende duas vezes', async () => {
    const h = await charged('rep');
    mp.approve(h.mpId);
    await syncSubscriptionPayment(h.tenantId, h.charge.id, deps());
    const before = await stateOf(h.tenantId);
    expect(await syncSubscriptionPayment(h.tenantId, h.charge.id, deps())).toBe('ALREADY');
    const direct = await withTenant(h.tenantId, (tx) =>
      approveSubscriptionPayment(tx, h.tenantId, h.charge.id, NOW),
    );
    expect(direct).toBe('ALREADY');
    expect((await stateOf(h.tenantId)).current_period_end).toEqual(before.current_period_end);
    const { rows } = await owner.query(
      `select id from audit_log where tenant_id = $1 and action = 'subscription.paid'`,
      [h.tenantId],
    );
    expect(rows).toHaveLength(1);
  });

  it('pagar em PAST_DUE: período começa agora, e o plano e o ciclo valem', async () => {
    const h = await charged('late');
    await owner.query(`update tenant set status = 'PAST_DUE', trial_ends_at = $2 where id = $1`, [
      h.tenantId,
      new Date(NOW.getTime() - 3 * DAY),
    ]);
    await owner.query(
      `update subscription set current_period_end = $2, plan = 'ESSENCIAL' where tenant_id = $1`,
      [h.tenantId, new Date(NOW.getTime() - 3 * DAY)],
    );
    mp.approve(h.mpId);
    expect(await syncSubscriptionPayment(h.tenantId, h.charge.id, deps())).toBe('APPROVED');
    const [row] = await paymentsOf(h.tenantId);
    expect(row!.period_start!.getTime()).toBe(NOW.getTime());
    const state = await stateOf(h.tenantId);
    expect(state).toMatchObject({ status: 'ACTIVE', plan: 'POUSADA', billing_cycle: 'MONTHLY' });
    expect(state.current_period_end!.getTime()).toBe(addCalendarMonths(NOW, 1).getTime());
  });

  it('Pix vencido no MP vira EXPIRED; valor divergente não aprova', async () => {
    const a = await charged('exp');
    mp.expire(a.mpId);
    expect(await syncSubscriptionPayment(a.tenantId, a.charge.id, deps())).toBe('CLOSED');
    expect((await paymentsOf(a.tenantId))[0]!.status).toBe('EXPIRED');

    const b = await charged('mism');
    mp.payments.set(b.mpId, { ...mp.payments.get(b.mpId)!, status: 'approved', amountCents: 100 });
    expect(await syncSubscriptionPayment(b.tenantId, b.charge.id, deps())).toBe('IGNORED');
    expect((await paymentsOf(b.tenantId))[0]!.status).toBe('PENDING');
    expect((await stateOf(b.tenantId)).status).toBe('TRIAL');
  });

  it('a varredura aprova um PENDING aprovado no MP', async () => {
    const h = await charged('sweep');
    const other = await charged('sweep2');
    mp.approve(h.mpId);
    const result = await sweepSubscriptionPayments(only(h.tenantId, other.tenantId), deps());
    expect(result).toEqual({ synced: 2, failed: 0 });
    expect((await paymentsOf(h.tenantId))[0]!.status).toBe('APPROVED');
    expect((await stateOf(h.tenantId)).status).toBe('ACTIVE');
    expect((await paymentsOf(other.tenantId))[0]!.status).toBe('PENDING');
  });

  it('a varredura confere o Pix CANCELLED com id do MP: pago no MP sem webhook, credita os dias', async () => {
    // Troca de plano com o cancelamento no MP falhando: o Pix antigo segue pagável lá.
    async function switched(tag: string) {
      const h = await charged(tag);
      mp.failNext('UNAVAILABLE');
      const next = await createSubscriptionCharge(
        h.headers,
        h.slug,
        { plan: 'HOTEL', billingCycle: 'YEARLY' },
        deps(),
      );
      expect((await paymentsOf(h.tenantId)).map((r) => r.status)).toEqual(['CANCELLED', 'PENDING']);
      return { ...h, next };
    }
    const paid = await switched('cxpaid');
    const unpaid = await switched('cxunpaid');
    mp.approve(paid.mpId);

    const result = await sweepSubscriptionPayments(only(paid.tenantId, unpaid.tenantId), deps());
    expect(result).toEqual({ synced: 4, failed: 0 });

    const trialEnd = new Date(NOW.getTime() + 20 * DAY);
    const [old, current] = await paymentsOf(paid.tenantId);
    expect(old).toMatchObject({ id: paid.charge.id, status: 'APPROVED' });
    expect(current).toMatchObject({ id: paid.next.id, status: 'PENDING' });
    const state = await stateOf(paid.tenantId);
    expect(state.status).toBe('ACTIVE');
    expect(state.current_period_end!.getTime()).toBe(addCalendarMonths(trialEnd, 1).getTime());
    const { rows: alerts } = await owner.query<{ metadata: Record<string, unknown> }>(
      `select metadata from audit_log
        where tenant_id = $1 and action = 'subscription.late_payment' and entity_id = $2`,
      [paid.tenantId, paid.charge.id],
    );
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.metadata).toMatchObject({
      alert: true,
      previousStatus: 'CANCELLED',
      planApplied: false,
    });

    // Não pago: fica como estava.
    expect((await paymentsOf(unpaid.tenantId)).map((r) => r.status)).toEqual([
      'CANCELLED',
      'PENDING',
    ]);
    expect((await stateOf(unpaid.tenantId)).status).toBe('TRIAL');

    // Passadas 24 h do vencimento, o CANCELLED sai da varredura (não é reconsultado para sempre).
    const later = new Date(NOW.getTime() + DAY + SUBSCRIPTION_SWEEP_WINDOW_MS + 60_000);
    expect(await sweepSubscriptionPayments(only(unpaid.tenantId), deps(later))).toEqual({
      synced: 0,
      failed: 0,
    });
  });

  it('o job payments.sweep roda a assinatura sem o app OAuth; sem plataforma, não', async () => {
    const h = await charged('job');
    mp.approve(h.mpId);
    expect(process.env.MP_CLIENT_ID).toBeUndefined();
    try {
      setPlatformMpForTests(null);
      expect(await runPaymentsSweep({ now: () => NOW }, only(h.tenantId))).toMatchObject({
        pix: 0,
        subscriptions: { synced: 0, failed: 0 },
      });
      expect((await paymentsOf(h.tenantId))[0]!.status).toBe('PENDING');

      setPlatformMpForTests(platform);
      expect(await runPaymentsSweep({ now: () => NOW }, only(h.tenantId))).toMatchObject({
        subscriptions: { synced: 1, failed: 0 },
      });
      expect((await paymentsOf(h.tenantId))[0]!.status).toBe('APPROVED');
    } finally {
      setPlatformMpForTests(undefined);
    }
  });

  it('o documento não aparece em nenhum audit_log.metadata', async () => {
    const h = await charged('audit');
    await saveBillingDocument(h.headers, h.slug, { document: '529.982.247-25' });
    mp.approve(h.mpId);
    await syncSubscriptionPayment(h.tenantId, h.charge.id, deps());
    const { rows } = await owner.query<{ action: string; metadata: unknown }>(
      'select action, metadata from audit_log where tenant_id = $1',
      [h.tenantId],
    );
    expect(rows.map((r) => r.action)).toEqual(
      expect.arrayContaining(['subscription.document_saved', 'subscription.paid']),
    );
    const dump = JSON.stringify(rows);
    expect(dump).not.toContain(CNPJ_DIGITS);
    expect(dump).not.toContain(CPF_DIGITS);
    expect(dump).not.toContain('11.222.333');
  });
});
