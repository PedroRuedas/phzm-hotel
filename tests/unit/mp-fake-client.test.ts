import { afterEach, describe, expect, it, vi } from 'vitest';

import { MpError } from '@/modules/payments/mp/client';
import { FakeMp } from '@/modules/payments/mp/fake-client';
import { getMpClient, setMpClientForTests } from '@/modules/payments/mp/get-client';

const input = {
  idempotencyKey: 'k1',
  amountCents: 10000,
  description: 'Sinal',
  expiresAt: new Date('2026-12-09T15:00:00Z'),
  externalReference: 'pay-1',
  notificationUrl: null,
  payer: {
    email: 'a@b.com',
    firstName: 'A',
    lastName: 'B',
    documentType: 'CPF' as const,
    document: '52998224725',
  },
};

afterEach(() => {
  setMpClientForTests(null);
  vi.unstubAllEnvs();
});

describe('FakeMp', () => {
  it('createPix honra a chave de idempotência e registra as chamadas', async () => {
    const mp = new FakeMp();
    const a = await mp.createPix('t', input);
    const b = await mp.createPix('t', input);
    expect(b).toBe(a);
    expect(mp.payments.size).toBe(1);
    expect(mp.callsTo('createPix')).toHaveLength(2);
    expect(a.qrCode).toBeTruthy();
  });

  it('approve e reject mudam o status visto por getPayment', async () => {
    const mp = new FakeMp();
    const a = await mp.createPix('t', input);
    mp.approve(a.id);
    expect((await mp.getPayment('t', a.id)).status).toBe('approved');
    const b = await mp.createPix('t', { ...input, idempotencyKey: 'k2' });
    mp.reject(b.id);
    expect((await mp.getPayment('t', b.id)).status).toBe('rejected');
  });

  it('failNext faz só a próxima chamada falhar', async () => {
    const mp = new FakeMp();
    mp.failNext('UNAVAILABLE');
    await expect(mp.me('t')).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await expect(mp.me('t')).resolves.toMatchObject({ userId: '900100' });
  });

  it('refund é idempotente, limitado ao valor pago, e o total vira refunded', async () => {
    const mp = new FakeMp();
    const p = await mp.createPix('t', input);
    await expect(
      mp.refund('t', p.id, { idempotencyKey: 'r0', amountCents: 100 }),
    ).rejects.toBeInstanceOf(MpError);
    mp.approve(p.id);
    const r1 = await mp.refund('t', p.id, { idempotencyKey: 'r1', amountCents: 4000 });
    expect(await mp.refund('t', p.id, { idempotencyKey: 'r1', amountCents: 4000 })).toBe(r1);
    await expect(
      mp.refund('t', p.id, { idempotencyKey: 'r2', amountCents: 7000 }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    await mp.refund('t', p.id, { idempotencyKey: 'r3', amountCents: 6000 });
    expect((await mp.getPayment('t', p.id)).status).toBe('refunded');
  });

  it('setRefundStatus rejeita um estorno em processamento', async () => {
    const mp = new FakeMp();
    const p = await mp.createPix('t', input);
    mp.approve(p.id);
    const r = await mp.refund('t', p.id, { idempotencyKey: 'r1', amountCents: 1000 });
    expect(mp.setRefundStatus(r.id, 'rejected').status).toBe('rejected');
  });
});

describe('getMpClient', () => {
  it('devolve o cliente injetado', () => {
    const mp = new FakeMp();
    setMpClientForTests(mp);
    expect(getMpClient()).toBe(mp);
  });

  it('com MP_FAKE=1 fora de produção devolve um FakeMp único do processo', () => {
    vi.stubEnv('MP_FAKE', '1');
    vi.stubEnv('NODE_ENV', 'test');
    expect(getMpClient()).toBeInstanceOf(FakeMp);
    expect(getMpClient()).toBe(getMpClient());
  });

  it('MP_FAKE=1 é ignorado em produção num endereço público', () => {
    vi.stubEnv('MP_FAKE', '1');
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('APP_URL', 'https://reservas.phzm.com.br');
    expect(getMpClient).toThrow();
  });

  it('MP_FAKE=1 é ignorado em produção sem APP_URL', () => {
    vi.stubEnv('MP_FAKE', '1');
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('APP_URL', '');
    expect(getMpClient).toThrow();
  });

  it.each(['http://localhost:3100', 'http://127.0.0.1:3101', 'http://[::1]:3000'])(
    'em produção (next start do E2E) com APP_URL local %s, MP_FAKE=1 vale',
    (url) => {
      vi.stubEnv('MP_FAKE', '1');
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('APP_URL', url);
      expect(getMpClient()).toBeInstanceOf(FakeMp);
    },
  );

  it('um host que só começa com "localhost" não conta como local', () => {
    vi.stubEnv('MP_FAKE', '1');
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('APP_URL', 'https://localhost.evil.example');
    expect(getMpClient).toThrow();
  });

  it('sem MP_FAKE=1, nem localhost usa o falso', () => {
    vi.stubEnv('MP_FAKE', '');
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('APP_URL', 'http://localhost:3000');
    vi.stubEnv('MP_CLIENT_ID', '');
    expect(getMpClient).toThrow();
  });
});
