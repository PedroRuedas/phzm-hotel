import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MpError } from '@/modules/payments/mp/client';
import { HttpMpClient } from '@/modules/payments/mp/http-client';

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
