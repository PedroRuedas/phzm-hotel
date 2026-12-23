import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { MpError } from '@/modules/payments/mp/client';
import { HttpMpClient } from '@/modules/payments/mp/http-client';

import authorizedPaymentRaw from './fixtures/mp-preapproval-authorized-payment.json';
import authorizedPaymentsSearch from './fixtures/mp-preapproval-authorized-payments-search.json';
import searchPage1 from './fixtures/mp-preapproval-authorized-payments-search-page1.json';
import searchPage2 from './fixtures/mp-preapproval-authorized-payments-search-page2.json';
import preapprovalCreated from './fixtures/mp-preapproval-created.json';

type Call = { url: string; init: RequestInit & { headers: Record<string, string> } };

let calls: Call[];
let responder: (call: Call) => Response | Promise<Response>;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const TOKEN = 'APP_USR-token-super-secreto';
const client = new HttpMpClient({ clientId: 'cid', clientSecret: 'csecret' });

const pixInput = {
  idempotencyKey: 'pay-1',
  amountCents: 15050,
  description: 'Sinal da reserva',
  expiresAt: new Date('2026-12-09T15:30:00.000Z'),
  externalReference: 'pay-1',
  notificationUrl: 'https://hotel.example/api/webhooks/mercadopago/t1',
  payer: {
    email: 'a@b.com',
    firstName: 'Ana',
    lastName: 'Silva',
    documentType: 'CPF' as const,
    document: '52998224725',
  },
};

const mpPayment = {
  id: 987654,
  status: 'pending',
  transaction_amount: 150.5,
  external_reference: 'pay-1',
  collector_id: 555,
  date_of_expiration: '2026-12-09T12:30:00.000-03:00',
  point_of_interaction: { transaction_data: { qr_code: '0002PIX', qr_code_base64: 'QkFTRTY0' } },
};

beforeEach(() => {
  calls = [];
  responder = () => json(mpPayment, 201);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: Call['init']) => {
      const call = { url, init };
      calls.push(call);
      return responder(call);
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('HttpMpClient.createPix', () => {
  it('envia valor em reais, chave de idempotência, pix e CPF; mapeia o QR', async () => {
    const out = await client.createPix(TOKEN, pixInput);
    expect(calls).toHaveLength(1);
    const { url, init } = calls[0]!;
    expect(url).toBe('https://api.mercadopago.com/v1/payments');
    expect(init.method).toBe('POST');
    expect(init.headers['X-Idempotency-Key']).toBe('pay-1');
    expect(init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    const body = JSON.parse(String(init.body));
    expect(body.transaction_amount).toBe(150.5);
    expect(body.payment_method_id).toBe('pix');
    expect(body.external_reference).toBe('pay-1');
    expect(body.notification_url).toBe('https://hotel.example/api/webhooks/mercadopago/t1');
    expect(body.payer).toMatchObject({
      email: 'a@b.com',
      first_name: 'Ana',
      last_name: 'Silva',
      identification: { type: 'CPF', number: '52998224725' },
    });
    expect(body.date_of_expiration).toBe('2026-12-09T12:30:00.000-03:00');
    expect(out).toMatchObject({
      id: '987654',
      status: 'pending',
      amountCents: 15050,
      externalReference: 'pay-1',
      collectorId: '555',
      qrCode: '0002PIX',
      qrCodeBase64: 'QkFTRTY0',
    });
    expect(out.dateOfExpiration?.toISOString()).toBe('2026-12-09T15:30:00.000Z');
  });

  it('envia CNPJ como identification.type CNPJ (assinatura da plataforma)', async () => {
    await client.createPix(TOKEN, {
      ...pixInput,
      payer: { ...pixInput.payer, documentType: 'CNPJ', document: '11222333000181' },
    });
    expect(JSON.parse(String(calls[0]!.init.body)).payer.identification).toEqual({
      type: 'CNPJ',
      number: '11222333000181',
    });
  });

  it('sem credenciais OAuth, a troca de código é recusada sem chamar o MP', async () => {
    const platform = new HttpMpClient();
    await expect(platform.refresh('rt')).rejects.toThrow('sem credenciais OAuth');
    expect(calls).toHaveLength(0);
  });

  it('omite notification_url quando for nula', async () => {
    await client.createPix(TOKEN, { ...pixInput, notificationUrl: null });
    expect(JSON.parse(String(calls[0]!.init.body))).not.toHaveProperty('notification_url');
  });

  it('401 vira MpError UNAUTHORIZED', async () => {
    responder = () => json({ message: 'invalid token' }, 401);
    await expect(client.createPix(TOKEN, pixInput)).rejects.toMatchObject({
      name: 'MpError',
      code: 'UNAUTHORIZED',
      status: 401,
    });
  });

  it('nunca escreve o token no console nem na mensagem de erro', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {}),
    );
    responder = () => json({ message: `Bearer ${TOKEN} inválido` }, 401);
    const err = await client.createPix(TOKEN, pixInput).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MpError);
    expect((err as MpError).message).not.toContain(TOKEN);
    for (const spy of spies) expect(JSON.stringify(spy.mock.calls)).not.toContain(TOKEN);
  });
});

describe('HttpMpClient: erros e demais chamadas', () => {
  it('404 -> NOT_FOUND, 400 -> BAD_REQUEST, 5xx -> UNAVAILABLE', async () => {
    for (const [status, code] of [
      [404, 'NOT_FOUND'],
      [400, 'BAD_REQUEST'],
      [500, 'UNAVAILABLE'],
      [503, 'UNAVAILABLE'],
    ] as const) {
      responder = () => json({ message: 'x' }, status);
      await expect(client.getPayment(TOKEN, '1')).rejects.toMatchObject({ code, status });
    }
  });

  it('falha de rede ou timeout -> UNAVAILABLE', async () => {
    responder = () => {
      throw new TypeError('fetch failed');
    };
    await expect(client.getPayment(TOKEN, '1')).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    responder = () => {
      throw new DOMException('timeout', 'TimeoutError');
    };
    await expect(client.getPayment(TOKEN, '1')).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });

  it('getPayment: GET /v1/payments/{id} com sinal de timeout', async () => {
    responder = () => json({ ...mpPayment, status: 'approved' });
    const p = await client.getPayment(TOKEN, '987654');
    expect(calls[0]!.url).toBe('https://api.mercadopago.com/v1/payments/987654');
    expect(calls[0]!.init.method).toBe('GET');
    expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal);
    expect(p.status).toBe('approved');
  });

  it('cancelPayment: PUT com status cancelled', async () => {
    responder = () => json({ ...mpPayment, status: 'cancelled' });
    const p = await client.cancelPayment(TOKEN, '987654');
    expect(calls[0]!.init.method).toBe('PUT');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ status: 'cancelled' });
    expect(p.status).toBe('cancelled');
  });

  it('refund: valor em reais, chave de idempotência e status', async () => {
    responder = () => json({ id: 42, status: 'approved', amount: 20.25 }, 201);
    const r = await client.refund(TOKEN, '987654', { idempotencyKey: 'ref-1', amountCents: 2025 });
    expect(calls[0]!.url).toBe('https://api.mercadopago.com/v1/payments/987654/refunds');
    expect(calls[0]!.init.headers['X-Idempotency-Key']).toBe('ref-1');
    expect(calls[0]!.init.headers['X-Render-In-Process-Refunds']).toBe('true');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ amount: 20.25 });
    expect(r).toEqual({ id: '42', status: 'approved', amountCents: 2025 });
  });

  it('consulta um estorno específico sem reenviar o POST', async () => {
    responder = () => json({ id: 42, status: 'pending', amount: 30 });
    await expect(client.getRefund(TOKEN, '987654', '42')).resolves.toEqual({
      id: '42',
      status: 'pending',
      amountCents: 3000,
    });
    expect(calls[0]!.url).toBe('https://api.mercadopago.com/v1/payments/987654/refunds/42');
    expect(calls[0]!.init.method).toBe('GET');
    expect(calls[0]!.init.headers['X-Render-In-Process-Refunds']).toBe('true');
    expect(calls[0]!.init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('me: lê id e nickname', async () => {
    responder = () => json({ id: 777, nickname: 'HOTEL' });
    expect(await client.me(TOKEN)).toEqual({ userId: '777', nickname: 'HOTEL' });
    expect(calls[0]!.url).toBe('https://api.mercadopago.com/users/me');
    responder = () => json({ id: 778 });
    expect(await client.me(TOKEN)).toEqual({ userId: '778', nickname: null });
  });

  it('exchangeCode e refresh: corpo do /oauth/token e mapeamento dos tokens', async () => {
    responder = () =>
      json({
        access_token: 'AT',
        refresh_token: 'RT',
        expires_in: 15552000,
        user_id: 777,
        public_key: 'PK',
        live_mode: true,
      });
    const t = await client.exchangeCode({
      code: 'c',
      codeVerifier: 'v',
      redirectUri: 'https://x/cb',
    });
    expect(calls[0]!.url).toBe('https://api.mercadopago.com/oauth/token');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      client_id: 'cid',
      client_secret: 'csecret',
      grant_type: 'authorization_code',
      code: 'c',
      code_verifier: 'v',
      redirect_uri: 'https://x/cb',
    });
    expect(t).toEqual({
      accessToken: 'AT',
      refreshToken: 'RT',
      expiresInSeconds: 15552000,
      userId: '777',
      publicKey: 'PK',
      liveMode: true,
    });
    await client.refresh('RT');
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({
      client_id: 'cid',
      client_secret: 'csecret',
      grant_type: 'refresh_token',
      refresh_token: 'RT',
    });
  });
});

const preapprovalInput = {
  reason: 'Phzm Hotel - plano Essencial (mensal)',
  externalReference: 'sub:5f1c0d7a-0000-4000-8000-000000000001',
  payerEmail: 'dono@hotel.example',
  frequency: 12 as const,
  amountCents: 9950,
  startDate: new Date('2026-12-22T14:10:00.000Z'),
  backUrl: 'https://phzm.com.br/hotel-teste/painel/assinatura?cartao=retorno',
};

/** Todas as chaves de um objeto, em qualquer profundidade. */
function allKeys(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(allKeys);
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    return Object.entries(value).flatMap(([k, v]) => [k, ...allKeys(v)]);
  }
  return [];
}

function expectNoCardKeys(value: unknown): void {
  for (const key of allKeys(value)) {
    expect(key.toLowerCase()).not.toMatch(/card|last_?four|bin|token/);
  }
}

describe('HttpMpClient: preapproval (assinatura no cartão)', () => {
  it('createPreapproval: POST /preapproval com reais, meses, BRL, pending e start_date ISO', async () => {
    responder = () => json(preapprovalCreated, 201);
    const out = await client.createPreapproval(TOKEN, preapprovalInput);
    const { url, init } = calls[0]!;
    expect(url).toBe('https://api.mercadopago.com/preapproval');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    const body = JSON.parse(String(init.body));
    expect(body).toEqual({
      reason: preapprovalInput.reason,
      external_reference: preapprovalInput.externalReference,
      payer_email: 'dono@hotel.example',
      back_url: preapprovalInput.backUrl,
      status: 'pending',
      auto_recurring: {
        frequency: 12,
        frequency_type: 'months',
        transaction_amount: 99.5,
        currency_id: 'BRL',
        start_date: '2026-12-22T14:10:00.000Z',
      },
    });
    expect(out).toEqual({
      id: '2c938084726fca480172750000000000',
      status: 'pending',
      externalReference: 'sub:5f1c0d7a-0000-4000-8000-000000000001',
      initPoint:
        'https://www.mercadopago.com.br/subscriptions/checkout?preapproval_id=2c938084726fca480172750000000000',
      nextPaymentDate: new Date('2026-12-22T14:10:00.000Z'),
      amountCents: 9950,
      frequency: 12,
      frequencyType: 'months',
    });
  });

  it('createPreapproval envia notification_url só quando informada', async () => {
    responder = () => json(preapprovalCreated, 201);
    await client.createPreapproval(TOKEN, {
      ...preapprovalInput,
      notificationUrl: 'https://phzm.com.br/api/webhooks/mercadopago/platform',
    });
    expect(JSON.parse(String(calls[0]!.init.body)).notification_url).toBe(
      'https://phzm.com.br/api/webhooks/mercadopago/platform',
    );
  });

  it('nenhuma chave dos tipos traz dado do cartão, mesmo com a resposta gravada trazendo', async () => {
    responder = () => json(preapprovalCreated);
    expectNoCardKeys(await client.getPreapproval(TOKEN, preapprovalCreated.id));
    responder = () => json(authorizedPaymentRaw);
    expectNoCardKeys(await client.getAuthorizedPayment(TOKEN, '6114264375'));
    responder = () => json(authorizedPaymentsSearch);
    expectNoCardKeys(await client.searchAuthorizedPayments(TOKEN, preapprovalCreated.id));
  });

  it('resposta sem id ou com status desconhecido vira erro do Zod, nunca objeto parcial', async () => {
    const withoutId: Record<string, unknown> = { ...preapprovalCreated };
    delete withoutId.id;
    responder = () => json(withoutId);
    await expect(client.getPreapproval(TOKEN, 'x')).rejects.toBeInstanceOf(z.ZodError);
    responder = () => json({ ...preapprovalCreated, status: 'finished' });
    await expect(client.getPreapproval(TOKEN, 'x')).rejects.toBeInstanceOf(z.ZodError);
    responder = () => json({ ...authorizedPaymentRaw, status: 'whatever' });
    await expect(client.getAuthorizedPayment(TOKEN, '1')).rejects.toBeInstanceOf(z.ZodError);
  });

  it('404 vira MpError NOT_FOUND', async () => {
    responder = () => json({ message: 'not found' }, 404);
    await expect(client.getPreapproval(TOKEN, 'nao-existe')).rejects.toMatchObject({
      name: 'MpError',
      code: 'NOT_FOUND',
    });
    await expect(client.getAuthorizedPayment(TOKEN, '1')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('getPreapproval: GET /preapproval/{id}', async () => {
    responder = () => json({ ...preapprovalCreated, status: 'authorized' });
    const p = await client.getPreapproval(TOKEN, 'abc/1');
    expect(calls[0]!.url).toBe('https://api.mercadopago.com/preapproval/abc%2F1');
    expect(calls[0]!.init.method).toBe('GET');
    expect(p.status).toBe('authorized');
  });

  it('updatePreapproval: PUT com status e valor em reais', async () => {
    responder = () => json({ ...preapprovalCreated, status: 'cancelled' });
    const p = await client.updatePreapproval(TOKEN, 'pa1', { status: 'cancelled' });
    expect(calls[0]!.url).toBe('https://api.mercadopago.com/preapproval/pa1');
    expect(calls[0]!.init.method).toBe('PUT');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ status: 'cancelled' });
    expect(p.status).toBe('cancelled');

    responder = () => json(preapprovalCreated);
    await client.updatePreapproval(TOKEN, 'pa1', { amountCents: 19990 });
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({
      auto_recurring: { transaction_amount: 199.9, currency_id: 'BRL' },
    });
  });

  it('getAuthorizedPayment: GET /authorized_payments/{id} com valor em centavos e payment', async () => {
    responder = () => json(authorizedPaymentRaw);
    const ap = await client.getAuthorizedPayment(TOKEN, '6114264375');
    expect(calls[0]!.url).toBe('https://api.mercadopago.com/authorized_payments/6114264375');
    expect(ap).toEqual({
      id: '6114264375',
      preapprovalId: '2c938084726fca480172750000000000',
      status: 'processed',
      paymentId: '1311234567',
      amountCents: 9950,
      debitDate: new Date('2026-12-22T14:10:00.000Z'),
    });
  });

  it('searchAuthorizedPayments: GET /authorized_payments/search?preapproval_id=', async () => {
    responder = () => json(authorizedPaymentsSearch);
    const list = await client.searchAuthorizedPayments(TOKEN, 'pa 1');
    expect(calls[0]!.url).toBe(
      'https://api.mercadopago.com/authorized_payments/search?preapproval_id=pa+1&offset=0&limit=50',
    );
    expect(calls).toHaveLength(1);
    expect(list.map((a) => [a.id, a.status, a.paymentId])).toEqual([
      ['6114264375', 'processed', '1311234567'],
      ['6114264399', 'scheduled', null],
    ]);
  });

  it('searchAuthorizedPayments pagina até paging.total, avançando pelo que veio', async () => {
    // O MP pode devolver menos que o `limit` pedido: o offset avança pelo tamanho da página.
    responder = ({ url }) => json(url.includes('offset=0') ? searchPage1 : searchPage2);
    const list = await client.searchAuthorizedPayments(TOKEN, 'pa1');
    expect(calls.map((c) => c.url)).toEqual([
      'https://api.mercadopago.com/authorized_payments/search?preapproval_id=pa1&offset=0&limit=50',
      'https://api.mercadopago.com/authorized_payments/search?preapproval_id=pa1&offset=2&limit=50',
    ]);
    expect(list.map((a) => a.id)).toEqual(['7114264301', '7114264302', '7114264303']);
    expectNoCardKeys(list);
  });

  it('searchAuthorizedPayments para numa página vazia e no teto de páginas', async () => {
    responder = () => json({ paging: { offset: 0, limit: 50, total: 10 }, results: [] });
    await expect(client.searchAuthorizedPayments(TOKEN, 'pa1')).resolves.toEqual([]);
    expect(calls).toHaveLength(1);

    // `total` absurdo: o teto de segurança corta o laço.
    calls = [];
    responder = ({ url }) => {
      const offset = Number(new URL(url).searchParams.get('offset'));
      return json({
        paging: { offset, limit: 1, total: 1_000_000 },
        results: [{ ...searchPage2.results[0], id: 8_000_000_000 + offset }],
      });
    };
    const list = await client.searchAuthorizedPayments(TOKEN, 'pa1');
    expect(calls).toHaveLength(20);
    expect(list).toHaveLength(20);
  });
});
