import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WaError, waCodeFor, type TemplateComponent } from '@/modules/whatsapp/api/client';
import { FakeWhatsApp } from '@/modules/whatsapp/api/fake-client';
import {
  getProcessFakeWhatsApp,
  getWhatsAppClient,
  setWhatsAppClientForTests,
  whatsappConfigured,
  whatsappSenderId,
} from '@/modules/whatsapp/api/get-client';
import { HttpWhatsAppClient } from '@/modules/whatsapp/api/http-client';

type Call = { url: string; init: RequestInit & { headers: Record<string, string> } };

let calls: Call[];
let responder: (call: Call) => Response | Promise<Response>;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const TOKEN = 'EAAG-token-super-secreto-da-meta';
const PHONE = '5511987654321';
const BODY_TEXT = 'Olá Ana, sua reserva PHZ-123 está confirmada.';
const client = new HttpWhatsAppClient({
  phoneNumberId: '1234567890',
  accessToken: TOKEN,
  graphVersion: 'v25.0',
});

const components: TemplateComponent[] = [
  {
    type: 'body',
    parameters: [
      { type: 'text', parameter_name: 'nome', text: 'Ana' },
      { type: 'text', parameter_name: 'codigo', text: 'PHZ-123' },
    ],
  },
  { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: 'abc' }] },
];

beforeEach(() => {
  calls = [];
  responder = () => json({ messaging_product: 'whatsapp', messages: [{ id: 'wamid.HBgN' }] });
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
  vi.unstubAllEnvs();
  setWhatsAppClientForTests(null);
});

async function caught(promise: Promise<unknown>): Promise<WaError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(WaError);
    return err as WaError;
  }
  throw new Error('esperava WaError');
}

describe('HttpWhatsAppClient.sendTemplate', () => {
  it('manda o Bearer, a URL do número e o template com language.code pt_BR', async () => {
    const out = await client.sendTemplate({
      to: PHONE,
      template: 'reserva_confirmada',
      language: 'pt_BR',
      components,
    });
    expect(out).toEqual({ messageId: 'wamid.HBgN' });
    expect(calls).toHaveLength(1);
    const { url, init } = calls[0]!;
    expect(url).toBe('https://graph.facebook.com/v25.0/1234567890/messages');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(init.headers['Content-Type']).toBe('application/json');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const body = JSON.parse(String(init.body));
    expect(body).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: PHONE,
      type: 'template',
      template: { name: 'reserva_confirmada', language: { code: 'pt_BR' }, components },
    });
  });

  it('resposta sem messages[0].id → UNAVAILABLE', async () => {
    responder = () => json({ messaging_product: 'whatsapp', messages: [] });
    const err = await caught(
      client.sendTemplate({ to: PHONE, template: 't', language: 'pt_BR', components: [] }),
    );
    expect(err.code).toBe('UNAVAILABLE');
    expect(err.status).toBe(200);
  });
});

describe('HttpWhatsAppClient.sendText', () => {
  it('manda texto sem prévia de link', async () => {
    const out = await client.sendText({ to: PHONE, body: BODY_TEXT });
    expect(out.messageId).toBe('wamid.HBgN');
    const body = JSON.parse(String(calls[0]!.init.body));
    expect(body).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: PHONE,
      type: 'text',
      text: { preview_url: false, body: BODY_TEXT },
    });
  });
});

describe('erros da Meta', () => {
  function metaError(code: number, status = 400) {
    return () =>
      json(
        {
          error: {
            message: `(#${code}) Recipient ${PHONE} falhou para ${TOKEN}`,
            type: 'OAuthException',
            code,
            fbtrace_id: 'Axyz',
          },
        },
        status,
      );
  }

  it.each([
    [131026, 400, 'RECIPIENT'],
    [190, 401, 'UNAUTHORIZED'],
    [132001, 404, 'TEMPLATE'],
    [130429, 400, 'RATE_LIMITED'],
    [100, 400, 'BAD_REQUEST'],
  ] as const)('código %i (HTTP %i) → %s com metaCode', async (metaCode, status, code) => {
    responder = metaError(metaCode, status);
    const err = await caught(client.sendText({ to: PHONE, body: BODY_TEXT }));
    expect(err.code).toBe(code);
    expect(err.metaCode).toBe(metaCode);
    expect(err.status).toBe(status);
    expect(err.message).toBe(`WA_${code}`);
  });

  it('503 sem corpo JSON → UNAVAILABLE sem metaCode', async () => {
    responder = () => new Response('Service Unavailable', { status: 503 });
    const err = await caught(client.sendText({ to: PHONE, body: BODY_TEXT }));
    expect(err.code).toBe('UNAVAILABLE');
    expect(err.metaCode).toBeNull();
    expect(err.status).toBe(503);
  });

  it('erro de rede ou tempo esgotado → UNAVAILABLE com status 0', async () => {
    responder = () => {
      throw new TypeError(`fetch failed for ${PHONE}`);
    };
    const err = await caught(client.sendText({ to: PHONE, body: BODY_TEXT }));
    expect(err.code).toBe('UNAVAILABLE');
    expect(err.status).toBe(0);
    expect(err.metaCode).toBeNull();
  });

  it('a mensagem de erro nunca leva token, telefone ou corpo', async () => {
    for (const r of [
      metaError(131026),
      metaError(190, 401),
      () => new Response(`erro ${TOKEN} ${PHONE}`, { status: 500 }),
      () => {
        throw new Error(`rede ${TOKEN} ${PHONE} ${BODY_TEXT}`);
      },
    ]) {
      responder = r;
      const err = await caught(client.sendText({ to: PHONE, body: BODY_TEXT }));
      const dump = `${err.message} ${err.stack ?? ''} ${JSON.stringify(err)} ${String(err.cause ?? '')}`;
      expect(dump).not.toContain(TOKEN);
      expect(dump).not.toContain(PHONE);
      expect(dump).not.toContain(BODY_TEXT);
    }
  });
});

describe('waCodeFor', () => {
  it.each([
    [0, 400, 'UNAUTHORIZED'],
    [190, 401, 'UNAUTHORIZED'],
    [3, 400, 'UNAUTHORIZED'],
    [10, 403, 'UNAUTHORIZED'],
    [131005, 403, 'UNAUTHORIZED'],
    [4, 400, 'RATE_LIMITED'],
    [80007, 400, 'RATE_LIMITED'],
    [130429, 429, 'RATE_LIMITED'],
    [131056, 400, 'RATE_LIMITED'],
    [132000, 400, 'TEMPLATE'],
    [132001, 400, 'TEMPLATE'],
    [132012, 400, 'TEMPLATE'],
    [132015, 400, 'TEMPLATE'],
    [132016, 400, 'TEMPLATE'],
    [131026, 400, 'RECIPIENT'],
    [131047, 400, 'RECIPIENT'],
    [131050, 400, 'RECIPIENT'],
    [131051, 400, 'RECIPIENT'],
    [131000, 500, 'UNAVAILABLE'],
    [null, 503, 'UNAVAILABLE'],
    [null, 0, 'UNAVAILABLE'],
    [100, 400, 'BAD_REQUEST'],
    [null, 400, 'BAD_REQUEST'],
  ] as const)('(%j, %i) → %s', (metaCode, status, code) => {
    expect(waCodeFor(metaCode, status)).toBe(code);
  });

  it('o código da Meta vence o status HTTP', () => {
    expect(waCodeFor(131026, 500)).toBe('RECIPIENT');
  });
});

describe('FakeWhatsApp', () => {
  it('guarda o envio e devolve wamid.FAKE-<n>', async () => {
    const fake = new FakeWhatsApp();
    const a = await fake.sendTemplate({
      to: PHONE,
      template: 'reserva_confirmada',
      language: 'pt_BR',
      components,
    });
    const b = await fake.sendText({ to: PHONE, body: 'oi' });
    expect(a.messageId).toBe('wamid.FAKE-1');
    expect(b.messageId).toBe('wamid.FAKE-2');
    expect(fake.sent).toEqual([
      { to: PHONE, template: 'reserva_confirmada', components, messageId: 'wamid.FAKE-1' },
      { to: PHONE, body: 'oi', messageId: 'wamid.FAKE-2' },
    ]);
  });

  it('idBase desloca os ids', async () => {
    const fake = new FakeWhatsApp(500);
    expect((await fake.sendText({ to: PHONE, body: 'x' })).messageId).toBe('wamid.FAKE-501');
  });

  it('failNext lança uma vez o WaError pedido e não registra o envio', async () => {
    const fake = new FakeWhatsApp();
    fake.failNext('RECIPIENT', 131026);
    const err = await caught(fake.sendText({ to: PHONE, body: 'x' }));
    expect(err.code).toBe('RECIPIENT');
    expect(err.metaCode).toBe(131026);
    expect(fake.sent).toHaveLength(0);
    fake.failNext('UNAVAILABLE');
    const err2 = await caught(fake.sendText({ to: PHONE, body: 'x' }));
    expect(err2.metaCode).toBeNull();
    expect(err2.status).toBe(503);
    await expect(fake.sendText({ to: PHONE, body: 'x' })).resolves.toEqual({
      messageId: 'wamid.FAKE-1',
    });
  });

  it('deliver, read e fail devolvem o corpo do webhook da Meta', async () => {
    const at = new Date('2026-12-22T15:00:00.000Z');
    const fake = new FakeWhatsApp(0, () => at);
    const { messageId } = await fake.sendText({ to: PHONE, body: 'x' });

    const delivered = fake.deliver(messageId);
    expect(delivered.object).toBe('whatsapp_business_account');
    const value = delivered.entry[0]!.changes[0]!.value;
    expect(delivered.entry[0]!.changes[0]!.field).toBe('messages');
    expect(value.metadata.phone_number_id).toBe('FAKE');
    expect(value.statuses).toEqual([
      {
        id: messageId,
        status: 'delivered',
        timestamp: String(at.getTime() / 1000),
        recipient_id: PHONE,
        pricing: { billable: true, pricing_model: 'PMP', category: 'utility' },
      },
    ]);

    expect(fake.read(messageId).entry[0]!.changes[0]!.value.statuses![0]!.status).toBe('read');

    const failed = fake.fail(messageId, 131026).entry[0]!.changes[0]!.value.statuses![0]!;
    expect(failed.status).toBe('failed');
    expect(failed.errors).toEqual([{ code: 131026, title: 'Falha simulada' }]);
  });

  it('receive monta uma mensagem recebida de texto', () => {
    const fake = new FakeWhatsApp(0, () => new Date('2026-12-22T15:00:00.000Z'));
    const body = fake.receive('551187654321', 'PARAR');
    const message = body.entry[0]!.changes[0]!.value.messages![0]!;
    expect(message).toMatchObject({
      from: '551187654321',
      type: 'text',
      text: { body: 'PARAR' },
    });
    expect(message.id).toMatch(/^wamid\.FAKE-IN-\d+$/);
  });
});

describe('getWhatsAppClient e whatsappConfigured', () => {
  const FOUR = {
    WHATSAPP_PHONE_NUMBER_ID: '1234567890',
    WHATSAPP_ACCESS_TOKEN: TOKEN,
    WHATSAPP_APP_SECRET: 'segredo',
    WHATSAPP_VERIFY_TOKEN: 'verifica',
  };

  function clearWa(): void {
    for (const name of [...Object.keys(FOUR), 'WHATSAPP_FAKE', 'WHATSAPP_GRAPH_VERSION']) {
      vi.stubEnv(name, '');
    }
  }

  it('sem envs: não configurado, sem cliente e sem remetente', () => {
    clearWa();
    expect(whatsappConfigured()).toBe(false);
    expect(getWhatsAppClient()).toBeNull();
    expect(whatsappSenderId()).toBeNull();
    expect(getProcessFakeWhatsApp()).toBeNull();
  });

  it('WHATSAPP_FAKE=1 fora de produção: o fake do processo, remetente FAKE', () => {
    clearWa();
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('WHATSAPP_FAKE', '1');
    expect(whatsappConfigured()).toBe(true);
    const fake = getProcessFakeWhatsApp();
    expect(fake).toBeInstanceOf(FakeWhatsApp);
    expect(getWhatsAppClient()).toBe(fake);
    expect(getProcessFakeWhatsApp()).toBe(fake);
    expect(whatsappSenderId()).toBe('FAKE');
  });

  it('WHATSAPP_FAKE=1 em produção com endereço público é ignorado', () => {
    clearWa();
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('APP_URL', 'https://hotel.com.br');
    vi.stubEnv('WHATSAPP_FAKE', '1');
    expect(whatsappConfigured()).toBe(false);
    expect(getWhatsAppClient()).toBeNull();
  });

  it('as quatro envs: cliente HTTP com o número das envs, lido a cada chamada', async () => {
    clearWa();
    for (const [k, v] of Object.entries(FOUR)) vi.stubEnv(k, v);
    expect(whatsappConfigured()).toBe(true);
    expect(whatsappSenderId()).toBe('1234567890');
    const c = getWhatsAppClient();
    expect(c).toBeInstanceOf(HttpWhatsAppClient);
    await c!.sendText({ to: PHONE, body: 'x' });
    expect(calls[0]!.url).toBe('https://graph.facebook.com/v25.0/1234567890/messages');

    vi.stubEnv('WHATSAPP_GRAPH_VERSION', 'v26.0');
    await getWhatsAppClient()!.sendText({ to: PHONE, body: 'x' });
    expect(calls[1]!.url).toBe('https://graph.facebook.com/v26.0/1234567890/messages');

    vi.stubEnv('WHATSAPP_VERIFY_TOKEN', '');
    expect(whatsappConfigured()).toBe(false);
    expect(getWhatsAppClient()).toBeNull();
  });

  it('setWhatsAppClientForTests injeta e null volta ao padrão', () => {
    clearWa();
    const fake = new FakeWhatsApp();
    setWhatsAppClientForTests(fake);
    expect(getWhatsAppClient()).toBe(fake);
    expect(whatsappConfigured()).toBe(true);
    expect(whatsappSenderId()).toBe('FAKE');
    setWhatsAppClientForTests(null);
    expect(getWhatsAppClient()).toBeNull();
  });
});
