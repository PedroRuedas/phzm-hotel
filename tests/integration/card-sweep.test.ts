import { createHmac, randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// Antes do primeiro `sealSecret`: o documento é cifrado com esta chave.
process.env.PAYMENTS_ENCRYPTION_KEY = randomBytes(32).toString('base64');

import {
  cancelCardSubscriptionCore,
  startCardSubscription,
} from '@/modules/billing/card-subscription';
import { syncCardSubscription } from '@/modules/billing/card-sync';
import { handlePlatformWebhook } from '@/modules/billing/platform-webhook';
import { FAKE_PLATFORM_TOKEN, type PlatformMp } from '@/modules/billing/platform-mp';
import { createSubscriptionCharge, saveBillingDocument } from '@/modules/billing/subscription';
import { addCalendarMonths, syncSubscriptionPayment } from '@/modules/billing/subscription-sync';
import { MpError, type AuthorizedPayment } from '@/modules/payments/mp/client';
import { FakeMp } from '@/modules/payments/mp/fake-client';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { db } from '@/server/db/client';
import type { OwnerQuery } from '@/server/db/owner';
import { runCardSweep } from '@/worker/jobs/billing-card-sweep';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';

const PASSWORD = 'senha-super-segura';
// Data própria: as linhas que outros arquivos deixam no banco ficam longe desta janela.
const NOW = new Date('2035-03-10T15:00:00.000Z');
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const TRIAL_END = new Date(NOW.getTime() + 20 * DAY);
const CNPJ = '11.222.333/0001-81';
const APP_URL = 'https://phzm.example.com';
const SECRET = 'segredo-da-varredura';

let owner: pg.Client;
let mp: FakeMp;
let platform: PlatformMp;

interface Hotel {
  tenantId: string;
  slug: string;
  headers: Headers;
  userId: string;
}

async function hotel(tag: string, opts: { trialEndsAt?: Date; status?: string } = {}) {
  const suffix = `csweep-${tag}-${randomUUID().slice(0, 6)}`;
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
  await owner.query(
    `update tenant set trial_ends_at = $2, status = coalesce($3::tenant_status, status)
      where id = $1`,
    [reg.tenantId, opts.trialEndsAt ?? TRIAL_END, opts.status ?? null],
  );
  const headers = await signInHeaders(email, PASSWORD);
  await saveBillingDocument(headers, slug, { document: CNPJ });
  const { rows } = await owner.query<{ id: string }>(`select id from "user" where email = $1`, [
    email,
  ]);
  return { tenantId: reg.tenantId, slug, headers, userId: rows[0]!.id } satisfies Hotel;
}

const deps = (now = NOW) => ({ now: () => now, platform, appUrl: APP_URL });

/** A owner sem filtro, como o worker: a varredura enxerga também as linhas de outros testes. */
function ownerDb(): OwnerQuery {
  return {
    async query<R extends Record<string, unknown>>(text: string, values: unknown[] = []) {
      const { rows } = await owner.query(text, values);
      return { rows: rows as R[] };
    },
  };
}

const sweep = (now = NOW) => runCardSweep({ now: () => now, platform }, ownerDb());

const POUSADA_MENSAL = { plan: 'POUSADA', cycle: 'MONTHLY', payerEmail: 'dono@mp.com' } as const;

async function cardRows(tenantId: string) {
  const { rows } = await owner.query<{
    id: string;
    preapproval_id: string;
    status: string;
    start_date: Date;
    cancelled_at: Date | null;
  }>(
    `select id, preapproval_id, status::text, start_date, cancelled_at
       from card_preapproval where tenant_id = $1 order by created_at, id`,
    [tenantId],
  );
  return rows;
}

async function cardPayments(tenantId: string) {
  const { rows } = await owner.query<{ id: string; provider_authorized_payment_id: string }>(
    `select id, provider_authorized_payment_id from subscription_payment
      where tenant_id = $1 and method = 'CARD_MP' order by created_at, id`,
    [tenantId],
  );
  return rows;
}

async function periodEnd(tenantId: string): Promise<Date | null> {
  const { rows } = await owner.query<{ current_period_end: Date | null }>(
    `select current_period_end from subscription where tenant_id = $1`,
    [tenantId],
  );
  return rows[0]?.current_period_end ?? null;
}

async function audits(tenantId: string, action: string) {
  const { rows } = await owner.query<{ entity_id: string; metadata: Record<string, unknown> }>(
    `select entity_id, metadata from audit_log where tenant_id = $1 and action = $2
      order by created_at, id`,
    [tenantId, action],
  );
  return rows;
}

/** Ativa o cartão e autoriza no MP (a varredura ou o sync descobrem). */
async function start(h: Hotel, now = NOW) {
  await startCardSubscription(h.headers, h.slug, POUSADA_MENSAL, deps(now));
  const rows = await cardRows(h.tenantId);
  return rows[rows.length - 1]!;
}

async function activate(h: Hotel) {
  const row = await start(h);
  mp.fakeAuthorizePreapproval(row.preapproval_id);
  await syncCardSubscription(h.tenantId, row.preapproval_id, deps());
  return row;
}

/** Cobrança do MP com a data de débito no relógio do teste (o fake usa o relógio real). */
function charge(
  preapprovalId: string,
  outcome: 'approved' | 'rejected' | 'recycling',
  debitDate = new Date(NOW.getTime() - 60 * MIN),
): AuthorizedPayment {
  const ap = { ...mp.fakeChargePreapproval(preapprovalId, { outcome }), debitDate };
  mp.authorizedPayments.set(ap.id, ap);
  return ap;
}

async function approvePix(h: Hotel, now: Date) {
  const pix = await createSubscriptionCharge(
    h.headers,
    h.slug,
    { plan: 'POUSADA', billingCycle: 'MONTHLY' },
    deps(now),
  );
  const { rows } = await owner.query<{ provider_payment_id: string }>(
    `select provider_payment_id from subscription_payment where id = $1`,
    [pix.id],
  );
  mp.approve(rows[0]!.provider_payment_id);
  await expect(syncSubscriptionPayment(h.tenantId, pix.id, deps(now))).resolves.toBe('APPROVED');
}

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

beforeEach(() => {
  process.env.MP_PLATFORM_CARD_ENABLED = '1';
  mp = new FakeMp({ idBase: 5_000_000_000 + Math.floor(Math.random() * 1_000_000_000) });
  platform = { client: mp, accessToken: FAKE_PLATFORM_TOKEN };
});

afterEach(() => {
  delete process.env.MP_PLATFORM_CARD_ENABLED;
});

afterAll(async () => {
  await owner.end();
  await db.$disconnect();
});

describe('runCardSweep (billing.card-sweep)', () => {
  it('sem plataforma → zeros, sem consultar o banco', async () => {
    const unused: OwnerQuery = {
      query: () => Promise.reject(new Error('não devia consultar')),
    };
    await expect(runCardSweep({ now: () => NOW, platform: null }, unused)).resolves.toEqual({
      synced: 0,
      credited: 0,
      cancelled: 0,
      failed: 0,
    });
  });

  it('cobrança aprovada sem webhook → autorizado e creditado; de novo → credited 0', async () => {
    const h = await hotel('credit');
    const row = await start(h);
    mp.fakeAuthorizePreapproval(row.preapproval_id);
    const ap = charge(row.preapproval_id, 'approved');
    // Fora da janela de 45 dias: não é conferida.
    charge(row.preapproval_id, 'approved', new Date(NOW.getTime() - 50 * DAY));

    const first = await sweep();
    expect(first.credited).toBe(1);
    expect(first.failed).toBe(0);
    expect((await cardRows(h.tenantId))[0]!.status).toBe('AUTHORIZED');
    expect((await cardPayments(h.tenantId)).map((p) => p.provider_authorized_payment_id)).toEqual([
      ap.id,
    ]);
    expect(await periodEnd(h.tenantId)).toEqual(addCalendarMonths(TRIAL_END, 1));
    expect(mp.calls.every((c) => c.accessToken === FAKE_PLATFORM_TOKEN)).toBe(true);

    const again = await sweep();
    expect(again.credited).toBe(0);
    expect(await cardPayments(h.tenantId)).toHaveLength(1);
    expect(await periodEnd(h.tenantId)).toEqual(addCalendarMonths(TRIAL_END, 1));
  });

  it('cobrança nova depois da primeira página da busca do MP → creditada', async () => {
    const h = await hotel('pages');
    const row = await activate(h);
    // Anos de cobranças antigas (fora da janela) enchem a primeira página; a nova vem depois.
    for (let i = 0; i < mp.searchPageSize + 3; i += 1) {
      charge(row.preapproval_id, 'approved', new Date(NOW.getTime() - (400 - i) * DAY));
    }
    const ap = charge(row.preapproval_id, 'approved');

    const result = await sweep();
    expect(result.credited).toBe(1);
    expect((await cardPayments(h.tenantId)).map((p) => p.provider_authorized_payment_id)).toEqual([
      ap.id,
    ]);
    expect(
      mp.callsTo('searchAuthorizedPayments').filter((c) => c.args[0] === row.preapproval_id),
    ).toHaveLength(2);
  });

  it('varredura e webhook da mesma cobrança ao mesmo tempo → uma linha, período uma vez', async () => {
    const h = await hotel('race');
    const row = await activate(h);
    const ap = charge(row.preapproval_id, 'approved');

    const ts = NOW.getTime();
    const requestId = randomUUID();
    const v1 = createHmac('sha256', SECRET)
      .update(`id:${ap.id.toLowerCase()};request-id:${requestId};ts:${ts};`)
      .digest('hex');
    const type = 'subscription_authorized_payment';
    await Promise.all([
      sweep(),
      handlePlatformWebhook(
        {
          headers: new Headers({ 'x-signature': `ts=${ts},v1=${v1}`, 'x-request-id': requestId }),
          url: `http://localhost/api/webhooks/mercadopago/plataforma?data.id=${ap.id}&type=${type}`,
          bodyText: JSON.stringify({ type, data: { id: ap.id } }),
        },
        { secret: SECRET, platform, now: () => NOW },
      ),
    ]);
    expect(await cardPayments(h.tenantId)).toHaveLength(1);
    expect(await periodEnd(h.tenantId)).toEqual(addCalendarMonths(TRIAL_END, 1));
  });

  it('Pix aprovado com cartão PENDING (o vencimento mudou) → cancelado no MP e no banco', async () => {
    const h = await hotel('pixpend');
    const row = await start(h);
    await sweep();
    expect((await cardRows(h.tenantId))[0]!.status).toBe('PENDING');

    await approvePix(h, NOW);
    const result = await sweep();
    expect(result.cancelled).toBeGreaterThanOrEqual(1);
    const after = (await cardRows(h.tenantId))[0]!;
    expect(after.status).toBe('CANCELLED');
    expect(after.cancelled_at).toEqual(NOW);
    expect(mp.preapprovals.get(row.preapproval_id)!.status).toBe('cancelled');
    expect(
      (await audits(h.tenantId, 'subscription.card_cancelled')).map((a) => a.metadata),
    ).toEqual([{ by: 'sweep', reason: 'base_changed' }]);
  });

  it('PENDING de 8 dias → cancelado no MP e no banco', async () => {
    const h = await hotel('old');
    const row = await start(h, new Date(NOW.getTime() - 8 * DAY));
    await sweep();
    expect((await cardRows(h.tenantId))[0]!.status).toBe('CANCELLED');
    expect(mp.preapprovals.get(row.preapproval_id)!.status).toBe('cancelled');
    expect(
      (await audits(h.tenantId, 'subscription.card_cancelled')).map((a) => a.metadata),
    ).toEqual([{ by: 'sweep', reason: 'expired' }]);
  });

  it('PENDING de 8 dias autorizado pelo Dono no meio da varredura → não cancela', async () => {
    const h = await hotel('lateauth');
    const row = await start(h, new Date(NOW.getTime() - 8 * DAY));
    // O sync da varredura ainda vê `pending`; logo depois o Dono conclui o checkout.
    const get = mp.getPreapproval.bind(mp);
    let seen = 0;
    mp.getPreapproval = async (token: string, id: string) => {
      const result = await get(token, id);
      if (id === row.preapproval_id && ++seen === 1) mp.fakeAuthorizePreapproval(id);
      return result;
    };

    const result = await sweep();
    mp.getPreapproval = get;
    expect(result.failed).toBe(0);
    expect(mp.preapprovals.get(row.preapproval_id)!.status).toBe('authorized');
    expect(
      mp.callsTo('updatePreapproval').filter((c) => c.args[0] === row.preapproval_id && c.args[1]),
    ).toHaveLength(0);
    expect((await cardRows(h.tenantId))[0]!.status).toBe('AUTHORIZED');
    expect(await audits(h.tenantId, 'subscription.card_cancelled')).toHaveLength(0);
  });

  it('hotel PAST_DUE: 40 min depois não cancela; depois de um Pix aprovado, cancela', async () => {
    const h = await hotel('pastdue', {
      trialEndsAt: new Date(NOW.getTime() - 2 * DAY),
      status: 'PAST_DUE',
    });
    const row = await start(h);
    expect(row.start_date).toEqual(new Date(NOW.getTime() + 10 * MIN));

    await sweep(new Date(NOW.getTime() + 40 * MIN));
    expect((await cardRows(h.tenantId))[0]!.status).toBe('PENDING');
    expect(mp.preapprovals.get(row.preapproval_id)!.status).toBe('pending');

    await approvePix(h, new Date(NOW.getTime() + 41 * MIN));
    await sweep(new Date(NOW.getTime() + 50 * MIN));
    expect((await cardRows(h.tenantId))[0]!.status).toBe('CANCELLED');
    expect(mp.preapprovals.get(row.preapproval_id)!.status).toBe('cancelled');
  });

  it('PENDING de 8 dias que o MP não conhece → CANCELLED com o motivo; de 2 dias → intocado', async () => {
    const old = await hotel('ghostold');
    const recent = await hotel('ghostnew');
    const insert = (tenantId: string, createdAt: Date) =>
      owner.query<{ id: string }>(
        `insert into card_preapproval
           (id, tenant_id, preapproval_id, status, card_plan, card_cycle, card_amount, start_date,
            init_point, created_at)
         values ($1, $2, $3, 'PENDING', 'POUSADA', 'MONTHLY', 19900, $4, 'https://mp/checkout', $5)
         returning id::text as id`,
        [
          randomUUID(),
          tenantId,
          `ghost-${randomUUID()}`,
          new Date(TRIAL_END.getTime() - 3 * DAY),
          createdAt,
        ],
      );
    await insert(old.tenantId, new Date(NOW.getTime() - 8 * DAY));
    await insert(recent.tenantId, new Date(NOW.getTime() - 2 * DAY));

    const result = await sweep();
    expect(result.failed).toBe(0);
    expect((await cardRows(old.tenantId))[0]!.status).toBe('CANCELLED');
    expect(
      (await audits(old.tenantId, 'subscription.card_cancelled')).map((a) => a.metadata),
    ).toEqual([{ by: 'sweep', reason: 'expired_not_found' }]);
    expect((await cardRows(recent.tenantId))[0]!.status).toBe('PENDING');
    expect(await audits(recent.tenantId, 'subscription.card_cancelled')).toHaveLength(0);
  });

  it('flag desligada e cartão AUTHORIZED → a varredura ainda credita', async () => {
    const h = await hotel('flagoff');
    const row = await activate(h);
    delete process.env.MP_PLATFORM_CARD_ENABLED;
    charge(row.preapproval_id, 'approved');
    const result = await sweep();
    expect(result.credited).toBe(1);
    expect(await cardPayments(h.tenantId)).toHaveLength(1);
  });

  it('cartão cancelado há menos de 45 dias → cobrança tardia creditada; há 50 dias → fora', async () => {
    const recent = await hotel('cxrecent');
    const recentRow = await activate(recent);
    await cancelCardSubscriptionCore(recent.tenantId, 'owner', recent.userId, deps());
    charge(recentRow.preapproval_id, 'approved');

    const old = await hotel('cxold');
    const oldRow = await activate(old);
    await cancelCardSubscriptionCore(
      old.tenantId,
      'owner',
      old.userId,
      deps(new Date(NOW.getTime() - 50 * DAY)),
    );
    charge(oldRow.preapproval_id, 'approved');

    await sweep();
    expect(await cardPayments(recent.tenantId)).toHaveLength(1);
    expect(await audits(recent.tenantId, 'subscription.card_late_payment')).toHaveLength(1);
    expect(await cardPayments(old.tenantId)).toHaveLength(0);
  });

  it('erro num hotel não impede o outro; o job lança no fim', async () => {
    const bad = await hotel('bad');
    const good = await hotel('good');
    const badRow = await activate(bad);
    const goodRow = await activate(good);
    charge(badRow.preapproval_id, 'approved');
    charge(goodRow.preapproval_id, 'approved');

    const get = mp.getPreapproval.bind(mp);
    mp.getPreapproval = async (...args: Parameters<FakeMp['getPreapproval']>) => {
      if (args[1] === badRow.preapproval_id) {
        throw new MpError('UNAVAILABLE', 503, 'Falha simulada');
      }
      return get(...args);
    };

    await expect(sweep()).rejects.toThrow(/billing\.card-sweep/);
    expect(await cardPayments(good.tenantId)).toHaveLength(1);
    expect(await cardPayments(bad.tenantId)).toHaveLength(0);
    expect((await cardRows(bad.tenantId))[0]!.status).toBe('AUTHORIZED');
  });
});
