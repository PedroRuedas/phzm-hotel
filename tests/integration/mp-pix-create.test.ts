import { randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ZodError } from 'zod';

// Antes do primeiro `getEnv()`: com MP_CLIENT_ID a chave de cifra é obrigatória.
process.env.MP_CLIENT_ID = 'app-teste-123';
process.env.MP_CLIENT_SECRET = 'segredo-do-app';
process.env.PAYMENTS_ENCRYPTION_KEY = randomBytes(32).toString('base64');

import type { LocalDate } from '@/lib/dates';
import {
  createPublicReservation,
  type PublicReservationInput,
} from '@/modules/booking/public-booking';
import { retryPublicPix, submitPayerAndCreatePix } from '@/modules/booking/public-pix';
import { getPublicReservationView } from '@/modules/booking/public-reservation-view';
import { resolvePublicHotel } from '@/modules/booking/public-search';
import { createRoomType } from '@/modules/inventory/inventory';
import { FakeMp } from '@/modules/payments/mp/fake-client';
import { setMpClientForTests } from '@/modules/payments/mp/get-client';
import {
  ensurePixForReservation,
  notificationUrlFor,
  paymentModeFor,
  pixExpiresAt,
} from '@/modules/payments/pix';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { db } from '@/server/db/client';
import { RateLimitedError } from '@/server/security/rate-limit';
import { openSecret, sealSecret } from '@/server/security/secrets';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner } from '../setup/factories';

const PASSWORD = 'senha-super-segura';
const NOW = new Date('2034-01-05T15:30:00.000Z');
const CHECK_IN = '2034-02-10' as LocalDate;
const CHECK_OUT = '2034-02-12' as LocalDate;
const CPF = '529.982.247-25';
const CPF_DIGITS = '52998224725';
const MINUTE = 60_000;
let owner: pg.Client;
let mp: FakeMp;

interface Hotel {
  tenantId: string;
  slug: string;
  typeId: string;
  planId: string;
}

function ip(): string {
  return `teste-${randomUUID()}`;
}

/**
 * Hotel com reserva pelo site, um tipo (R$ 250/noite, sinal 30%) e `rooms` quartos. `mp`:
 * conexão do Mercado Pago gravada CONNECTED; `pixKey`: chave manual configurada.
 */
async function hotel(
  tag: string,
  opts: { mp?: boolean; pixKey?: boolean; rooms?: number } = {},
): Promise<Hotel> {
  const suffix = `pix-${tag}-${randomUUID().slice(0, 6)}`;
  const slug = `hotel-${suffix}`;
  const reg = await registerHotel({
    acceptTerms: true,
    ownerName: 'Maria Souza',
    email: `${suffix}@example.com`,
    password: PASSWORD,
    hotelName: `Hotel ${suffix}`,
    slug,
  });
  const headers = await signInHeaders(`${suffix}@example.com`, PASSWORD);
  const type = await createRoomType(headers, slug, {
    name: 'Standard',
    baseOccupancy: 2,
    maxOccupancy: 3,
    basePrice: 25000,
  });
  const { rows } = await owner.query<{ id: string }>(
    'select id from rate_plan where room_type_id = $1',
    [type.id],
  );
  const withKey = opts.pixKey ?? true;
  await owner.query(
    `insert into tenant_settings (tenant_id, public_booking_enabled, pix_key, pix_key_type,
                                  pix_holder_name, updated_at)
     values ($1, true, $2, $3, 'Pousada Teste', now())`,
    [reg.tenantId, withKey ? 'pix@pousada.com' : null, withKey ? 'EMAIL' : null],
  );
  for (let i = 0; i < (opts.rooms ?? 3); i++) {
    await createRoomAsOwner(owner, reg.tenantId, type.id, { name: `Q${i + 1}`, sortOrder: i });
  }
  if (opts.mp ?? true) await connect(reg.tenantId);
  return { tenantId: reg.tenantId, slug, typeId: type.id, planId: rows[0]!.id };
}

async function connect(tenantId: string) {
  await owner.query(
    `insert into mp_connection (tenant_id, mp_user_id, nickname, live_mode, access_token_enc,
       refresh_token_enc, expires_at, status, connected_by_user_id, updated_at)
     values ($1, '900100', 'HOTEL_TESTE', false, $2, null, $3, 'CONNECTED', 'u1', now())`,
    [tenantId, sealSecret('AT-PIX'), new Date(NOW.getTime() + 100 * 24 * 60 * MINUTE)],
  );
}

function input(h: Hotel, guest: Record<string, unknown> = {}): PublicReservationInput {
  return {
    guest: {
      name: 'Joana Lima de Souza',
      phone: '+5511987654321',
      email: 'joana@example.com',
      cpf: CPF,
      ...guest,
    },
    items: [
      {
        roomTypeId: h.typeId,
        ratePlanId: h.planId,
        checkIn: CHECK_IN,
        checkOut: CHECK_OUT,
        adults: 2,
        children: 0,
      },
    ],
    consent: true,
  } as PublicReservationInput;
}

async function book(h: Hotel, guest: Record<string, unknown> = {}) {
  return createPublicReservation(h.slug, input(h, guest), ip(), { now: () => NOW });
}

async function reservationOf(h: Hotel, token: string) {
  const { rows } = await owner.query<{
    id: string;
    status: string;
    deposit_amount: number;
    hold_expires_at: Date;
    guest_id: string;
  }>(
    `select id, status::text, deposit_amount, hold_expires_at, guest_id from reservation
      where tenant_id = $1 and public_token = $2`,
    [h.tenantId, token],
  );
  return rows[0]!;
}

async function paymentsOf(reservationId: string) {
  const { rows } = await owner.query<{
    id: string;
    kind: string;
    method: string;
    status: string;
    amount: number;
    provider_payment_id: string | null;
    provider_account_id: string | null;
    provider_status: string | null;
    qr_code: string | null;
    qr_code_base64: string | null;
    expires_at: Date | null;
  }>(
    `select id, kind::text, method::text, status::text, amount, provider_payment_id,
            provider_account_id, provider_status, qr_code, qr_code_base64, expires_at
       from payment where reservation_id = $1 order by created_at, id`,
    [reservationId],
  );
  return rows;
}

async function connectionStatus(tenantId: string) {
  const { rows } = await owner.query<{ status: string }>(
    'select status::text from mp_connection where tenant_id = $1',
    [tenantId],
  );
  return rows[0]?.status;
}

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

beforeEach(() => {
  mp = new FakeMp();
  setMpClientForTests(mp);
});

afterEach(() => {
  setMpClientForTests(null);
});

afterAll(async () => {
  await owner.end();
  await db.$disconnect();
});

describe('paymentModeFor e hotel reservável', () => {
  it('MP com a conexão de pé; MANUAL só com a chave; NONE sem nenhum', async () => {
    const both = await hotel('modo-ambos', { rooms: 0 });
    const onlyMp = await hotel('modo-mp', { pixKey: false, rooms: 0 });
    const onlyKey = await hotel('modo-chave', { mp: false, rooms: 0 });
    const none = await hotel('modo-nada', { mp: false, pixKey: false, rooms: 0 });
    expect(await paymentModeFor(both.tenantId, { now: () => NOW })).toBe('MP');
    expect(await paymentModeFor(onlyMp.tenantId, { now: () => NOW })).toBe('MP');
    expect(await paymentModeFor(onlyKey.tenantId, { now: () => NOW })).toBe('MANUAL');
    expect(await paymentModeFor(none.tenantId, { now: () => NOW })).toBe('NONE');

    // Hotel do MP sem chave Pix é reservável; sem nenhum dos dois, não.
    expect((await resolvePublicHotel(onlyMp.slug))?.paymentMode).toBe('MP');
    expect((await resolvePublicHotel(onlyKey.slug))?.paymentMode).toBe('MANUAL');
    expect(await resolvePublicHotel(none.slug)).toBeNull();
  });
});

describe('reserva pelo site num hotel do MP', () => {
  it('cria a reserva PENDING e um Pix do MP com QR, valor do sinal e idempotência = payment.id', async () => {
    const h = await hotel('cria');
    const { token } = await book(h);
    const r = await reservationOf(h, token);
    expect(r.status).toBe('PENDING');

    const payments = await paymentsOf(r.id);
    expect(payments).toHaveLength(1);
    const p = payments[0]!;
    expect(p).toMatchObject({
      kind: 'DEPOSIT',
      method: 'PIX_MP',
      status: 'PENDING',
      amount: r.deposit_amount,
      provider_account_id: '900100',
      provider_status: 'pending',
    });
    expect(p.qr_code).toMatch(/^00020126FAKEPIX/);
    expect(p.qr_code_base64).toBeTruthy();
    expect(p.provider_payment_id).toBeTruthy();

    const calls = mp.callsTo('createPix');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.accessToken).toBe('AT-PIX');
    const sent = calls[0]!.args[0] as {
      idempotencyKey: string;
      externalReference: string;
      amountCents: number;
      expiresAt: Date;
      notificationUrl: string | null;
      payer: { email: string; firstName: string; lastName: string; cpf: string };
    };
    expect(sent.idempotencyKey).toBe(p.id);
    expect(sent.externalReference).toBe(p.id);
    // 30% de R$ 500 = R$ 150 (o cliente HTTP manda transaction_amount = 150).
    expect(sent.amountCents).toBe(15000);
    expect(sent.amountCents).toBe(r.deposit_amount);
    expect(sent.payer).toEqual({
      email: 'joana@example.com',
      firstName: 'Joana',
      lastName: 'Lima de Souza',
      documentType: 'CPF',
      document: CPF_DIGITS,
    });
    // APP_URL dos testes é localhost: sem notification_url.
    expect(sent.notificationUrl).toBeNull();
    // Prazo de 30 min do site < mínimo do MP: vence em agora + 35 min.
    expect(sent.expiresAt.toISOString()).toBe(new Date(NOW.getTime() + 35 * MINUTE).toISOString());
    expect(p.expires_at!.toISOString()).toBe(sent.expiresAt.toISOString());

    // CPF guardado cifrado no hóspede.
    const { rows } = await owner.query<{ cpf_enc: string }>(
      'select cpf_enc from guest where id = $1',
      [r.guest_id],
    );
    expect(rows[0]!.cpf_enc).not.toContain(CPF_DIGITS);
    expect(openSecret(rows[0]!.cpf_enc)).toBe(CPF_DIGITS);

    const view = await getPublicReservationView(h.slug, token);
    expect(view).toMatchObject({
      paymentMode: 'MP',
      pixState: 'READY',
      mpPix: { qrCode: p.qr_code, qrCodeBase64: p.qr_code_base64 },
      // Com o QR na tela, a chave manual não aparece (evita pagar duas vezes).
      pix: null,
    });
    expect(JSON.stringify(view)).not.toContain(CPF_DIGITS);
  });

  it('chamar de novo reaproveita o Pix aberto (não cria outro)', async () => {
    const h = await hotel('reusa');
    const { token } = await book(h);
    const r = await reservationOf(h, token);
    const first = (await paymentsOf(r.id))[0]!;
    const again = await ensurePixForReservation(h.tenantId, r.id, undefined, { now: () => NOW });
    expect(again).toEqual({ ok: true, paymentId: first.id });
    expect(mp.callsTo('createPix')).toHaveLength(1);
    expect(await paymentsOf(r.id)).toHaveLength(1);
  });

  it('PENDING sem QR (criação parou no meio) é retomado com a mesma chave de idempotência', async () => {
    const h = await hotel('retoma');
    const { token } = await book(h);
    const r = await reservationOf(h, token);
    const p = (await paymentsOf(r.id))[0]!;
    await owner.query(
      'update payment set qr_code = null, qr_code_base64 = null, provider_payment_id = null where id = $1',
      [p.id],
    );
    const again = await ensurePixForReservation(h.tenantId, r.id, undefined, { now: () => NOW });
    expect(again).toEqual({ ok: true, paymentId: p.id });
    const keys = mp
      .callsTo('createPix')
      .map((c) => (c.args[0] as { idempotencyKey: string }).idempotencyKey);
    expect(keys).toEqual([p.id, p.id]);
    const after = await paymentsOf(r.id);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({
      provider_payment_id: p.provider_payment_id,
      qr_code: p.qr_code,
    });
  });

  it('duas tentativas ao mesmo tempo deixam um Pix aberto só', async () => {
    const h = await hotel('corrida');
    mp.failNext('UNAVAILABLE');
    const { token } = await book(h);
    const r = await reservationOf(h, token);
    const results = await Promise.all([
      retryPublicPix(h.slug, token, ip(), { now: () => NOW }),
      retryPublicPix(h.slug, token, ip(), { now: () => NOW }),
    ]);
    expect(results.every((x) => x?.ok)).toBe(true);
    const open = (await paymentsOf(r.id)).filter((p) => p.status === 'PENDING');
    expect(open).toHaveLength(1);
    expect(open[0]!.qr_code).toBeTruthy();
  });

  it('MP fora do ar: a reserva fica, o pagamento vira REJECTED e a view diz FAILED; tentar de novo cria outro com QR', async () => {
    const h = await hotel('falha');
    mp.failNext('UNAVAILABLE');
    const { token } = await book(h);
    const r = await reservationOf(h, token);
    expect(r.status).toBe('PENDING');
    const [failed] = await paymentsOf(r.id);
    expect(failed).toMatchObject({ method: 'PIX_MP', status: 'REJECTED', qr_code: null });
    const { rows: audits } = await owner.query<{ metadata: { reason: string } }>(
      `select metadata from audit_log where tenant_id = $1 and action = 'payment.pix_failed'`,
      [h.tenantId],
    );
    expect(audits.map((a) => a.metadata.reason)).toEqual(['UNAVAILABLE']);

    const view = await getPublicReservationView(h.slug, token);
    expect(view).toMatchObject({ paymentMode: 'MP', pixState: 'FAILED', mpPix: null });
    // Falhou: a chave manual configurada aparece como alternativa.
    expect(view!.pix?.key).toBe('pix@pousada.com');
    expect(await connectionStatus(h.tenantId)).toBe('CONNECTED');

    const retried = await retryPublicPix(h.slug, token, ip(), { now: () => NOW });
    expect(retried).toMatchObject({ ok: true });
    const payments = await paymentsOf(r.id);
    expect(payments.map((p) => p.status)).toEqual(['REJECTED', 'PENDING']);
    expect(payments[1]!.id).not.toBe(failed!.id);
    expect(payments[1]!.qr_code).toBeTruthy();
    // Cada tentativa tem a sua chave de idempotência.
    const keys = mp
      .callsTo('createPix')
      .map((c) => (c.args[0] as { idempotencyKey: string }).idempotencyKey);
    expect(keys).toEqual([failed!.id, payments[1]!.id]);
    expect((await getPublicReservationView(h.slug, token))?.pixState).toBe('READY');
  });

  it('token recusado (401): a conexão vai para NEEDS_RECONNECT e o hotel cai para o Pix manual', async () => {
    const h = await hotel('recusa');
    mp.failNext('UNAUTHORIZED');
    const { token } = await book(h);
    const r = await reservationOf(h, token);
    expect(r.status).toBe('PENDING');
    expect((await paymentsOf(r.id)).map((p) => p.status)).toEqual(['REJECTED']);
    expect(await connectionStatus(h.tenantId)).toBe('NEEDS_RECONNECT');
    expect(await paymentModeFor(h.tenantId, { now: () => NOW })).toBe('MANUAL');

    const view = await getPublicReservationView(h.slug, token);
    expect(view).toMatchObject({ paymentMode: 'MANUAL', pixState: null, mpPix: null });
    expect(view!.pix?.key).toBe('pix@pousada.com');
  });

  it('hotel só do MP (sem chave) depois de um 401: UNAVAILABLE, sem chave e sem "Tentar de novo"', async () => {
    const h = await hotel('so-mp-401', { pixKey: false });
    mp.failNext('UNAUTHORIZED');
    const { token } = await book(h);
    expect(await connectionStatus(h.tenantId)).toBe('NEEDS_RECONNECT');
    const view = await getPublicReservationView(h.slug, token);
    expect(view).toMatchObject({
      status: 'PENDING',
      paymentMode: 'NONE',
      pixState: 'UNAVAILABLE',
      mpPix: null,
      pix: null,
    });
  });

  it('reserva que deixou de esperar o sinal enquanto o MP respondia: cancela no MP e não grava o QR', async () => {
    const h = await hotel('fechou-no-meio');
    mp.failNext('UNAVAILABLE');
    const { token } = await book(h);
    const r = await reservationOf(h, token);
    // O MP responde depois que a recepção cancelou a reserva.
    const slow: FakeMp = Object.create(mp) as FakeMp;
    slow.createPix = async (accessToken, i) => {
      const created = await mp.createPix(accessToken, i);
      await owner.query(`update reservation set status = 'CANCELLED' where id = $1`, [r.id]);
      return created;
    };
    const result = await ensurePixForReservation(h.tenantId, r.id, undefined, {
      now: () => NOW,
      mp: slow,
    });
    expect(result).toEqual({ ok: false, reason: 'NOT_PAYABLE' });
    const cancelled = mp.callsTo('cancelPayment');
    expect(cancelled).toHaveLength(1);
    const mpId = cancelled[0]!.args[0] as string;
    expect(mp.payments.get(mpId)?.status).toBe('cancelled');
    // O pagamento local não fica PENDING para sempre: vira EXPIRED, sem QR, com o id do MP
    // (uma aprovação que escape do cancelamento ainda é achada pela sincronização).
    const latest = (await paymentsOf(r.id)).at(-1)!;
    expect(latest).toMatchObject({
      status: 'EXPIRED',
      qr_code: null,
      qr_code_base64: null,
      provider_payment_id: mpId,
    });
  });

  it('duas retomadas do mesmo Pix gravam e auditam uma vez só', async () => {
    const h = await hotel('retoma-dupla');
    const { token } = await book(h);
    const r = await reservationOf(h, token);
    const p = (await paymentsOf(r.id))[0]!;
    await owner.query(
      'update payment set qr_code = null, qr_code_base64 = null, provider_payment_id = null where id = $1',
      [p.id],
    );
    const auditsOf = async () =>
      Number(
        (
          await owner.query(
            `select count(*) n from audit_log where tenant_id = $1 and action = 'payment.pix_created' and entity_id = $2`,
            [h.tenantId, p.id],
          )
        ).rows[0].n,
      );
    const before = await auditsOf();
    const results = await Promise.all([
      ensurePixForReservation(h.tenantId, r.id, undefined, { now: () => NOW }),
      ensurePixForReservation(h.tenantId, r.id, undefined, { now: () => NOW }),
    ]);
    expect(results).toEqual([
      { ok: true, paymentId: p.id },
      { ok: true, paymentId: p.id },
    ]);
    expect(await auditsOf()).toBe(before + 1);
    expect(mp.callsTo('cancelPayment')).toHaveLength(0);
    expect((await paymentsOf(r.id))[0]!.provider_payment_id).toBe(p.provider_payment_id);
  });

  it('QR já emitido continua na tela mesmo se a conexão precisar ser refeita depois', async () => {
    const h = await hotel('qr-fica');
    const { token } = await book(h);
    await owner.query(`update mp_connection set status = 'NEEDS_RECONNECT' where tenant_id = $1`, [
      h.tenantId,
    ]);
    const view = await getPublicReservationView(h.slug, token);
    expect(view).toMatchObject({ paymentMode: 'MANUAL', pixState: 'READY', pix: null });
    expect(view!.mpPix?.qrCode).toBeTruthy();
  });

  it('CPF inválido ou ausente: erro em português e nada gravado', async () => {
    const h = await hotel('cpf');
    for (const cpf of ['123.456.789-00', '', undefined]) {
      const error = await book(h, { cpf }).catch((e: unknown) => e);
      expect(error, String(cpf)).toBeInstanceOf(ZodError);
      const issue = (error as ZodError).issues[0]!;
      expect(issue.path).toEqual(['guest', 'cpf']);
      expect(issue.message).toMatch(/CPF/);
    }
    const { rows } = await owner.query(
      'select count(*)::int n from reservation where tenant_id = $1',
      [h.tenantId],
    );
    expect(rows[0].n).toBe(0);
    expect(mp.calls).toHaveLength(0);
  });

  it('hotel sem MP ignora o CPF: não guarda e não chama o MP', async () => {
    const h = await hotel('manual', { mp: false });
    const { token } = await book(h, { cpf: '123' });
    const r = await reservationOf(h, token);
    expect(await paymentsOf(r.id)).toHaveLength(0);
    const { rows } = await owner.query('select cpf_enc from guest where id = $1', [r.guest_id]);
    expect(rows[0].cpf_enc).toBeNull();
    expect(mp.calls).toHaveLength(0);
    const view = await getPublicReservationView(h.slug, token);
    expect(view).toMatchObject({ paymentMode: 'MANUAL', pixState: null, mpPix: null });
  });

  it('notification_url só com APP_URL público; vencimento nunca antes do prazo da reserva', () => {
    expect(notificationUrlFor('t-1', 'http://localhost:3000')).toBeNull();
    expect(notificationUrlFor('t-1', 'http://127.0.0.1:3000')).toBeNull();
    expect(notificationUrlFor('t-1', 'https://reservas.phzm.com.br/')).toBe(
      'https://reservas.phzm.com.br/api/webhooks/mercadopago/t-1',
    );
    const hold = new Date(NOW.getTime() + 2 * 60 * MINUTE);
    expect(pixExpiresAt(hold, NOW)).toEqual(hold);
    expect(pixExpiresAt(new Date(NOW.getTime() + 10 * MINUTE), NOW)).toEqual(
      new Date(NOW.getTime() + 35 * MINUTE),
    );
    expect(pixExpiresAt(null, NOW)).toEqual(new Date(NOW.getTime() + 35 * MINUTE));
  });
});

describe('ensurePixForReservation sem MP ou sem pagador', () => {
  it('NO_MP sem conexão; NEEDS_PAYER sem CPF guardado', async () => {
    const h = await hotel('sem-mp', { mp: false });
    const { token } = await book(h);
    const r = await reservationOf(h, token);
    expect(await ensurePixForReservation(h.tenantId, r.id, undefined, { now: () => NOW })).toEqual({
      ok: false,
      reason: 'NO_MP',
    });
    await connect(h.tenantId);
    expect(await ensurePixForReservation(h.tenantId, r.id, undefined, { now: () => NOW })).toEqual({
      ok: false,
      reason: 'NEEDS_PAYER',
    });
    expect(await paymentsOf(r.id)).toHaveLength(0);
    // A view pede o CPF (link do balcão / hotel que ligou o MP depois).
    expect((await getPublicReservationView(h.slug, token))?.pixState).toBe('NEEDS_PAYER');
  });
});

describe('submitPayerAndCreatePix (tela do token, sem Pix ainda)', () => {
  /** Reserva PENDING sem Pix: feita antes de o hotel ligar o MP, sem e-mail (como no balcão). */
  async function pendingWithoutPix(tag: string) {
    const h = await hotel(tag, { mp: false });
    const { token } = await book(h);
    const r = await reservationOf(h, token);
    await owner.query('update guest set email = null where id = $1', [r.guest_id]);
    await connect(h.tenantId);
    return { h, token, r };
  }

  it('guarda o CPF cifrado e o e-mail que faltava, e gera o QR', async () => {
    const { h, token, r } = await pendingWithoutPix('payer');
    const view = await getPublicReservationView(h.slug, token);
    expect(view).toMatchObject({ pixState: 'NEEDS_PAYER', needsEmail: true });

    const result = await submitPayerAndCreatePix(
      h.slug,
      token,
      { cpf: CPF, email: 'novo@example.com' },
      ip(),
      { now: () => NOW },
    );
    expect(result).toMatchObject({ ok: true });
    const { rows } = await owner.query<{ cpf_enc: string; email: string }>(
      'select cpf_enc, email from guest where id = $1',
      [r.guest_id],
    );
    expect(openSecret(rows[0]!.cpf_enc)).toBe(CPF_DIGITS);
    expect(rows[0]!.email).toBe('novo@example.com');
    expect((await paymentsOf(r.id)).map((p) => p.status)).toEqual(['PENDING']);
    expect((await getPublicReservationView(h.slug, token))?.pixState).toBe('READY');
  });

  it('sem e-mail no cadastro e sem e-mail no pedido: recusa em português, nada gravado', async () => {
    const { h, token, r } = await pendingWithoutPix('payer-sem-email');
    const error = await submitPayerAndCreatePix(h.slug, token, { cpf: CPF }, ip(), {
      now: () => NOW,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ZodError);
    expect((error as ZodError).issues[0]!.path).toEqual(['email']);
    const { rows } = await owner.query('select cpf_enc from guest where id = $1', [r.guest_id]);
    expect(rows[0].cpf_enc).toBeNull();
    expect(mp.calls).toHaveLength(0);
  });

  it('CPF inválido: ZodError em português e nada gravado', async () => {
    const { h, token, r } = await pendingWithoutPix('payer-cpf');
    const error = await submitPayerAndCreatePix(
      h.slug,
      token,
      { cpf: '111.111.111-11', email: 'a@example.com' },
      ip(),
      { now: () => NOW },
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ZodError);
    expect((error as ZodError).issues[0]!.message).toMatch(/CPF/);
    const { rows } = await owner.query('select cpf_enc from guest where id = $1', [r.guest_id]);
    expect(rows[0].cpf_enc).toBeNull();
  });

  it('token de outro hotel, inexistente ou malformado: null, nada gravado', async () => {
    const { token, r } = await pendingWithoutPix('payer-alheio');
    const other = await hotel('payer-outro', { rooms: 0 });
    for (const [slug, t] of [
      [other.slug, token],
      [other.slug, 'A'.repeat(43)],
      [other.slug, 'curto'],
      [`nao-existe-${randomUUID()}`, token],
    ] as const) {
      expect(
        await submitPayerAndCreatePix(slug, t, { cpf: CPF, email: 'a@example.com' }, ip(), {
          now: () => NOW,
        }),
      ).toBeNull();
      expect(await retryPublicPix(slug, t, ip(), { now: () => NOW })).toBeNull();
    }
    const { rows } = await owner.query('select cpf_enc from guest where id = $1', [r.guest_id]);
    expect(rows[0].cpf_enc).toBeNull();
    expect(mp.calls).toHaveLength(0);
  });

  it('reserva que não está PENDING: recusa sem gravar', async () => {
    const { h, token, r } = await pendingWithoutPix('payer-confirmada');
    await owner.query(`update reservation set status = 'CONFIRMED' where id = $1`, [r.id]);
    expect(
      await submitPayerAndCreatePix(h.slug, token, { cpf: CPF, email: 'a@example.com' }, ip(), {
        now: () => NOW,
      }),
    ).toEqual({ ok: false, reason: 'NOT_PENDING' });
    expect(await retryPublicPix(h.slug, token, ip(), { now: () => NOW })).toEqual({
      ok: false,
      reason: 'NOT_PENDING',
    });
    const { rows } = await owner.query('select cpf_enc from guest where id = $1', [r.guest_id]);
    expect(rows[0].cpf_enc).toBeNull();
    expect(mp.calls).toHaveLength(0);
  });

  it('limite por IP (o mesmo da busca): RateLimitedError', async () => {
    const { h, token } = await pendingWithoutPix('payer-limite');
    const sameIp = ip();
    await owner.query(
      `insert into rate_limit_hit (key, hit_at) select $1, now() from generate_series(1, 60)`,
      [`booking:search:ip:${sameIp}`],
    );
    await expect(
      submitPayerAndCreatePix(h.slug, token, { cpf: CPF, email: 'a@example.com' }, sameIp, {
        now: () => NOW,
      }),
    ).rejects.toBeInstanceOf(RateLimitedError);
    await expect(retryPublicPix(h.slug, token, sameIp, { now: () => NOW })).rejects.toBeInstanceOf(
      RateLimitedError,
    );
    expect(mp.calls).toHaveLength(0);
  });

  it('com um Pix aberto (QR), o CPF guardado não é regravado', async () => {
    const h = await hotel('payer-qr-aberto');
    const { token } = await book(h);
    const r = await reservationOf(h, token);
    const p = (await paymentsOf(r.id))[0]!;
    const sealed = async () =>
      (
        await owner.query<{ cpf_enc: string }>('select cpf_enc from guest where id = $1', [
          r.guest_id,
        ])
      ).rows[0]!.cpf_enc;
    const before = await sealed();
    const result = await submitPayerAndCreatePix(h.slug, token, { cpf: '111.444.777-35' }, ip(), {
      now: () => NOW,
    });
    expect(result).toEqual({ ok: true, paymentId: p.id });
    expect(await sealed()).toBe(before);
    expect(openSecret(before)).toBe(CPF_DIGITS);
    expect(mp.callsTo('createPix')).toHaveLength(1);
  });

  it('a view de uma reserva nunca traz o QR de outra', async () => {
    const h = await hotel('isolada');
    const a = await book(h);
    const b = await book(h, { cpf: '111.444.777-35' });
    const ra = await reservationOf(h, a.token);
    const pa = (await paymentsOf(ra.id))[0]!;
    const viewB = JSON.stringify(await getPublicReservationView(h.slug, b.token));
    expect(viewB).not.toContain(pa.qr_code_base64!);
    expect(viewB).not.toContain(pa.qr_code!);
    expect(viewB).not.toContain(CPF_DIGITS);
    expect(viewB).not.toContain('11144477735');
  });
});
