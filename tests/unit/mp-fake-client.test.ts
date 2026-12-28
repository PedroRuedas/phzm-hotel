import { afterEach, describe, expect, it, vi } from 'vitest';

import { MpError } from '@/modules/payments/mp/client';
import { FakeMp } from '@/modules/payments/mp/fake-client';
import {
  getMpClient,
  getProcessFakeMp,
  setMpClientForTests,
} from '@/modules/payments/mp/get-client';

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

const preInput = {
  reason: 'Phzm Hotel - plano Essencial (mensal)',
  externalReference: 'sub:abc',
  payerEmail: 'outro-email@pagador.example',
  frequency: 1 as const,
  amountCents: 9950,
  startDate: new Date('2026-12-22T14:10:00Z'),
  backUrl: 'http://localhost:3000/h/painel/assinatura?cartao=retorno',
};

describe('FakeMp: preapproval e cobranças autorizadas', () => {
  it('sem opção: create fica pending com initPoint = backUrl até fakeAuthorizePreapproval', async () => {
    const mp = new FakeMp();
    const created = await mp.createPreapproval('PLAT', preInput);
    expect(created).toMatchObject({
      status: 'pending',
      initPoint: preInput.backUrl,
      externalReference: 'sub:abc',
      amountCents: 9950,
      frequency: 1,
      frequencyType: 'months',
    });
    expect((await mp.getPreapproval('PLAT', created.id)).status).toBe('pending');
    mp.fakeAuthorizePreapproval(created.id);
    expect((await mp.getPreapproval('PLAT', created.id)).status).toBe('authorized');
  });

  it('com autoAuthorizePreapproval: o primeiro get já devolve authorized e continua assim', async () => {
    const mp = new FakeMp({ autoAuthorizePreapproval: true });
    const created = await mp.createPreapproval('PLAT', preInput);
    expect(created.status).toBe('pending');
    expect((await mp.getPreapproval('PLAT', created.id)).status).toBe('authorized');
    expect((await mp.getPreapproval('PLAT', created.id)).status).toBe('authorized');
  });

  it('getProcessFakeMp com MP_FAKE=1 vem com a autorização automática ligada', async () => {
    vi.stubEnv('MP_FAKE', '1');
    vi.stubEnv('NODE_ENV', 'test');
    const mp = getProcessFakeMp();
    expect(mp).toBeInstanceOf(FakeMp);
    const created = await mp!.createPreapproval('PLAT', preInput);
    expect((await mp!.getPreapproval('PLAT', created.id)).status).toBe('authorized');
  });

  it('next_payment_date: o start_date na criação; reancorado na autorização e atualizado pela cobrança', async () => {
    const mp = new FakeMp();
    const p = await mp.createPreapproval('PLAT', preInput);
    expect(p.nextPaymentDate).toEqual(preInput.startDate);
    // Sem opção, autorizar e cobrar não mexem na data (o crédito ignora o start_date passado).
    mp.fakeAuthorizePreapproval(p.id);
    mp.fakeChargePreapproval(p.id, { outcome: 'approved' });
    expect((await mp.getPreapproval('PLAT', p.id)).nextPaymentDate).toEqual(preInput.startDate);

    const q = await mp.createPreapproval('PLAT', preInput);
    const authorizedOn = new Date('2026-12-27T13:00:00Z');
    expect(
      mp.fakeAuthorizePreapproval(q.id, { nextPaymentDate: authorizedOn }).nextPaymentDate,
    ).toEqual(authorizedOn);
    expect(await mp.getPreapproval('PLAT', q.id)).toMatchObject({
      status: 'authorized',
      nextPaymentDate: authorizedOn,
    });
    const nextMonth = new Date('2027-01-27T13:00:00Z');
    mp.fakeChargePreapproval(q.id, { outcome: 'approved', nextPaymentDate: nextMonth });
    expect((await mp.getPreapproval('PLAT', q.id)).nextPaymentDate).toEqual(nextMonth);
    mp.fakeChargePreapproval(q.id, { outcome: 'recycling', nextPaymentDate: null });
    expect((await mp.getPreapproval('PLAT', q.id)).nextPaymentDate).toBeNull();
  });

  it('get de id desconhecido -> NOT_FOUND', async () => {
    const mp = new FakeMp();
    await expect(mp.getPreapproval('PLAT', 'nada')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(mp.getAuthorizedPayment('PLAT', 'nada')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('updatePreapproval: valor em paused e qualquer mudança após cancelled -> BAD_REQUEST', async () => {
    const mp = new FakeMp();
    const p = await mp.createPreapproval('PLAT', preInput);
    mp.fakeAuthorizePreapproval(p.id);
    expect((await mp.updatePreapproval('PLAT', p.id, { amountCents: 19990 })).amountCents).toBe(
      19990,
    );
    await mp.updatePreapproval('PLAT', p.id, { status: 'paused' });
    await expect(mp.updatePreapproval('PLAT', p.id, { amountCents: 9950 })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect((await mp.updatePreapproval('PLAT', p.id, { status: 'authorized' })).status).toBe(
      'authorized',
    );
    mp.fakeCancelPreapproval(p.id);
    expect((await mp.getPreapproval('PLAT', p.id)).status).toBe('cancelled');
    await expect(
      mp.updatePreapproval('PLAT', p.id, { status: 'authorized' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      mp.updatePreapproval('PLAT', p.id, { status: 'cancelled' }),
    ).rejects.toBeInstanceOf(MpError);
  });

  it('fakeChargePreapproval aprovada: processed com payment approved do mesmo valor', async () => {
    const mp = new FakeMp();
    const p = await mp.createPreapproval('PLAT', preInput);
    mp.fakeAuthorizePreapproval(p.id);
    const ap = mp.fakeChargePreapproval(p.id, { outcome: 'approved' });
    expect(ap).toMatchObject({ preapprovalId: p.id, status: 'processed', amountCents: 9950 });
    expect(ap.paymentId).toBeTruthy();
    const payment = await mp.getPayment('PLAT', ap.paymentId!);
    expect(payment).toMatchObject({
      status: 'approved',
      amountCents: 9950,
      externalReference: 'sub:abc',
    });
    expect(await mp.getAuthorizedPayment('PLAT', ap.id)).toEqual(ap);
  });

  it('fakeChargePreapproval recusada e em recycling; search lista as do preapproval', async () => {
    const mp = new FakeMp();
    const p = await mp.createPreapproval('PLAT', preInput);
    const other = await mp.createPreapproval('PLAT', { ...preInput, externalReference: 'sub:x' });
    const rejected = mp.fakeChargePreapproval(p.id, { outcome: 'rejected' });
    expect(rejected.status).toBe('processed');
    expect((await mp.getPayment('PLAT', rejected.paymentId!)).status).toBe('rejected');
    const recycling = mp.fakeChargePreapproval(p.id, { outcome: 'recycling' });
    expect(recycling).toMatchObject({ status: 'recycling', paymentId: null });
    mp.fakeChargePreapproval(other.id, { outcome: 'approved' });
    const list = await mp.searchAuthorizedPayments('PLAT', p.id);
    expect(list.map((a) => a.id)).toEqual([rejected.id, recycling.id]);
  });

  it('search pagina como o MP: todas as cobranças, uma chamada por página', async () => {
    const mp = new FakeMp();
    const p = await mp.createPreapproval('PLAT', preInput);
    const ids = Array.from(
      { length: 45 },
      () => mp.fakeChargePreapproval(p.id, { outcome: 'approved' }).id,
    );
    const list = await mp.searchAuthorizedPayments('PLAT', p.id);
    expect(list.map((a) => a.id)).toEqual(ids);
    expect(mp.callsTo('searchAuthorizedPayments').map((c) => c.args[1])).toEqual([
      { offset: 0, limit: 20 },
      { offset: 20, limit: 20 },
      { offset: 40, limit: 20 },
    ]);
  });

  it('fakeRefundCardPayment muda o status do payment do cartão', async () => {
    const mp = new FakeMp();
    const p = await mp.createPreapproval('PLAT', preInput);
    const ap = mp.fakeChargePreapproval(p.id, { outcome: 'approved' });
    for (const status of ['in_mediation', 'charged_back', 'refunded'] as const) {
      mp.fakeRefundCardPayment(ap.paymentId!, status);
      expect((await mp.getPayment('PLAT', ap.paymentId!)).status).toBe(status);
    }
  });

  it('calls registra o token; payerEmail só aparece nos argumentos do createPreapproval', async () => {
    const mp = new FakeMp();
    const p = await mp.createPreapproval('PLAT-TOKEN', preInput);
    await mp.getPreapproval('PLAT-TOKEN', p.id);
    await mp.updatePreapproval('PLAT-TOKEN', p.id, { status: 'cancelled' });
    expect(mp.calls.map((c) => [c.method, c.accessToken])).toEqual([
      ['createPreapproval', 'PLAT-TOKEN'],
      ['getPreapproval', 'PLAT-TOKEN'],
      ['updatePreapproval', 'PLAT-TOKEN'],
    ]);
    expect(JSON.stringify(mp.callsTo('createPreapproval'))).toContain(preInput.payerEmail);
    expect(JSON.stringify([...mp.preapprovals.values()])).not.toContain(preInput.payerEmail);
  });

  it('failNext também vale para os métodos de preapproval', async () => {
    const mp = new FakeMp();
    mp.failNext('UNAVAILABLE');
    await expect(mp.createPreapproval('PLAT', preInput)).rejects.toMatchObject({
      code: 'UNAVAILABLE',
    });
    expect(mp.preapprovals.size).toBe(0);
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
