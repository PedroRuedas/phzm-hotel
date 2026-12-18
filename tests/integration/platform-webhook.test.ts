import { createHmac, randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

process.env.PAYMENTS_ENCRYPTION_KEY = randomBytes(32).toString('base64');
process.env.MP_PLATFORM_WEBHOOK_SECRET = 'segredo-da-plataforma';

import { POST as webhookRoute } from '@/app/api/webhooks/mercadopago/plataforma/route';
import { setPlatformMpForTests } from '@/modules/billing/platform-mp';
import { createSubscriptionCharge, saveBillingDocument } from '@/modules/billing/subscription';
import { addCalendarMonths } from '@/modules/billing/subscription-sync';
import { FakeMp } from '@/modules/payments/mp/fake-client';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { db } from '@/server/db/client';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';

const PASSWORD = 'senha-super-segura';
const SECRET = 'segredo-da-plataforma';
const DAY = 24 * 60 * 60 * 1000;
let owner: pg.Client;
let mp: FakeMp;

/** Hotel em PAST_DUE (venceu ontem), com CPF e uma cobrança POUSADA mensal pendente. */
async function charged(tag: string) {
  const suffix = `pwh-${tag}-${randomUUID().slice(0, 6)}`;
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
  await owner.query(`update tenant set status = 'PAST_DUE', trial_ends_at = $2 where id = $1`, [
    reg.tenantId,
    new Date(Date.now() - DAY),
  ]);
  const headers = await signInHeaders(email, PASSWORD);
  await saveBillingDocument(headers, slug, { document: '529.982.247-25' });
  const charge = await createSubscriptionCharge(headers, slug, {
    plan: 'POUSADA',
    billingCycle: 'MONTHLY',
  });
  const { rows } = await owner.query<{ provider_payment_id: string }>(
    'select provider_payment_id from subscription_payment where id = $1',
    [charge.id],
  );
  return { tenantId: reg.tenantId, chargeId: charge.id, mpId: rows[0]!.provider_payment_id };
}

function signed(
  dataId: string,
  opts: { secret?: string; ts?: number } = {},
): Record<string, string> {
  const ts = opts.ts ?? Date.now();
  const requestId = randomUUID();
  const v1 = createHmac('sha256', opts.secret ?? SECRET)
    .update(`id:${dataId};request-id:${requestId};ts:${ts};`)
    .digest('hex');
  return { 'x-signature': `ts=${ts},v1=${v1}`, 'x-request-id': requestId };
}

function notify(dataId: string, headers: Record<string, string>, type = 'payment') {
  const url = `http://localhost/api/webhooks/mercadopago/plataforma?data.id=${dataId}&type=${type}`;
  return webhookRoute(
    new Request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ action: `${type}.updated`, type, data: { id: dataId } }),
    }),
  );
}

async function stateOf(tenantId: string, chargeId: string) {
  const { rows } = await owner.query<{
    status: string;
    current_period_end: Date | null;
    payment_status: string;
    period_start: Date | null;
  }>(
    `select t.status::text, s.current_period_end, p.status::text as payment_status, p.period_start
       from tenant t
       join subscription s on s.tenant_id = t.id
       join subscription_payment p on p.tenant_id = t.id and p.id = $2
      where t.id = $1`,
    [tenantId, chargeId],
  );
  return rows[0]!;
}

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

beforeEach(() => {
  mp = new FakeMp({ idBase: 3_000_000_000 + Math.floor(Math.random() * 1_000_000_000) });
  setPlatformMpForTests({ client: mp, accessToken: 'AT-PLATAFORMA' });
});

afterEach(() => {
  setPlatformMpForTests(undefined);
});

afterAll(async () => {
  await owner.end();
  await db.$disconnect();
});

describe('POST /api/webhooks/mercadopago/plataforma', () => {
  it('aprovado no MP + webhook assinado → ACTIVE, período de 1 mês a partir de agora', async () => {
    const h = await charged('ok');
    mp.approve(h.mpId);
    const before = Date.now();
    const res = await notify(h.mpId, signed(h.mpId));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');

    const s = await stateOf(h.tenantId, h.chargeId);
    expect(s).toMatchObject({ status: 'ACTIVE', payment_status: 'APPROVED' });
    expect(s.period_start!.getTime()).toBeGreaterThanOrEqual(before);
    expect(s.current_period_end!.getTime()).toBe(addCalendarMonths(s.period_start!, 1).getTime());
    expect(mp.callsTo('getPayment')[0]!.accessToken).toBe('AT-PLATAFORMA');
  });

  it('repetido não estende o período de novo', async () => {
    const h = await charged('rep');
    mp.approve(h.mpId);
    await notify(h.mpId, signed(h.mpId));
    const first = await stateOf(h.tenantId, h.chargeId);
    expect((await notify(h.mpId, signed(h.mpId))).status).toBe(200);
    expect((await stateOf(h.tenantId, h.chargeId)).current_period_end).toEqual(
      first.current_period_end,
    );
    const { rows } = await owner.query(
      `select id from audit_log where tenant_id = $1 and action = 'subscription.paid'`,
      [h.tenantId],
    );
    expect(rows).toHaveLength(1);
  });

  it('assinatura errada, ausente ou velha → 401, e nada muda', async () => {
    const h = await charged('sig');
    mp.approve(h.mpId);
    expect((await notify(h.mpId, signed(h.mpId, { secret: 'outro' }))).status).toBe(401);
    expect((await notify(h.mpId, signed('999'))).status).toBe(401);
    expect((await notify(h.mpId, {})).status).toBe(401);
    expect((await notify(h.mpId, signed(h.mpId, { ts: Date.now() - 10 * 60_000 }))).status).toBe(
      401,
    );
    expect(await stateOf(h.tenantId, h.chargeId)).toMatchObject({
      status: 'PAST_DUE',
      payment_status: 'PENDING',
    });
    expect(mp.callsTo('getPayment')).toHaveLength(0);
  });

  it('id desconhecido ou outro tópico → 200, e nada muda', async () => {
    const h = await charged('unk');
    mp.approve(h.mpId);
    expect((await notify('424242', signed('424242'))).status).toBe(200);
    expect((await notify(h.mpId, signed(h.mpId), 'merchant_order')).status).toBe(200);
    expect(await stateOf(h.tenantId, h.chargeId)).toMatchObject({
      status: 'PAST_DUE',
      payment_status: 'PENDING',
    });
    expect(mp.callsTo('getPayment')).toHaveLength(0);
  });

  it('MP fora do ar → 200 (a varredura termina depois)', async () => {
    const h = await charged('down');
    mp.approve(h.mpId);
    mp.failNext('UNAVAILABLE');
    expect((await notify(h.mpId, signed(h.mpId))).status).toBe(200);
    expect((await stateOf(h.tenantId, h.chargeId)).payment_status).toBe('PENDING');
  });

  it('corpo acima de 64 KB → 413', async () => {
    const res = await webhookRoute(
      new Request('http://localhost/api/webhooks/mercadopago/plataforma', {
        method: 'POST',
        body: 'x'.repeat(65 * 1024),
      }),
    );
    expect(res.status).toBe(413);
  });
});
