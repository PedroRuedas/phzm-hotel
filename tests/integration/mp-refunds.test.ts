import { randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createRoomType } from '@/modules/inventory/inventory';
import { MpError } from '@/modules/payments/mp/client';
import { FakeMp } from '@/modules/payments/mp/fake-client';
import { sweepPayments } from '@/modules/payments/sweep';
import { syncMpPayment } from '@/modules/payments/sync';
import { CANCELLATION_TEMPLATES } from '@/modules/rates/policy';
import { cancelReservation } from '@/modules/reservations/change';
import { createDeskReservation } from '@/modules/reservations/desk';
import { getReservationFolio } from '@/modules/reservations/folio';
import { recordDeskPayment } from '@/modules/reservations/payments';
import {
  RefundChangedError,
  RefundExceedsPaidError,
  approveRefund,
  countRefundableOrphans,
  listRefundableOrphans,
  recordRefund,
  refundOrphan,
  registerManualRefund,
  retryRefund,
} from '@/modules/reservations/refunds';
import { lockReservation } from '@/modules/reservations/shared';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { ForbiddenError } from '@/server/auth/errors';
import { db } from '@/server/db/client';
import type { OwnerQuery } from '@/server/db/owner';
import { withTenant } from '@/server/db/tenant';
import { sealSecret } from '@/server/security/secrets';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner } from '../setup/factories';

process.env.MP_CLIENT_ID = 'app-teste-123';
process.env.MP_CLIENT_SECRET = 'segredo-do-app';
process.env.PAYMENTS_ENCRYPTION_KEY = randomBytes(32).toString('base64');

const PASSWORD = 'senha-super-segura';
const NOW = new Date('2034-02-01T15:00:00Z');
let owner: pg.Client;

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  await owner.end();
  await db.$disconnect();
});

async function setup(orphan = false) {
  const slug = `refund-mp-${randomUUID().slice(0, 8)}`;
  const { tenantId } = await registerHotel({
    acceptTerms: true,
    ownerName: 'Maria Souza',
    email: `${slug}@example.com`,
    password: PASSWORD,
    hotelName: 'Hotel Teste',
    slug,
  });
  const headers = await signInHeaders(`${slug}@example.com`, PASSWORD);
  async function staff(role: 'manager' | 'front_desk') {
    const email = `${slug}-${role}@example.com`;
    const { user } = await getAuth().api.signUpEmail({
      body: { name: role, email, password: PASSWORD },
    });
    await owner.query(
      `insert into member (id, organization_id, user_id, role, created_at)
       values (gen_random_uuid(), $1, $2, $3, now())`,
      [tenantId, user.id, role],
    );
    return signInHeaders(email, PASSWORD);
  }
  const manager = await staff('manager');
  const type = await createRoomType(headers, slug, {
    name: 'Standard',
    baseOccupancy: 2,
    maxOccupancy: 2,
    basePrice: 25000,
  });
  const room = await createRoomAsOwner(owner, tenantId, type.id);
  const { rows: plans } = await owner.query<{ id: string }>(
    'select id from rate_plan where room_type_id = $1',
    [type.id],
  );
  const { reservationId, code } = await createDeskReservation(headers, slug, {
    guest: { name: 'Joana Lima' },
    stays: [
      {
        roomId: room.id,
        ratePlanId: plans[0]!.id,
        checkIn: '2034-02-11',
        checkOut: '2034-02-12',
        adults: 2,
      },
    ],
  });
  await owner.query('update reservation set policy_snapshot = $2 where id = $1', [
    reservationId,
    JSON.stringify(CANCELLATION_TEMPLATES.MODERATE),
  ]);
  const mp = new FakeMp();
  await owner.query(
    `insert into mp_connection (tenant_id, mp_user_id, live_mode, access_token_enc,
       expires_at, status, connected_by_user_id, updated_at)
     values ($1, $2, false, $3, '2040-01-01', 'CONNECTED', 'u1', now())`,
    [tenantId, mp.sellerUserId, sealSecret('AT-REFUND')],
  );
  async function payment(amount: number, orphan = false) {
    const paymentId = randomUUID();
    const pix = await mp.createPix('AT-REFUND', {
      idempotencyKey: paymentId,
      externalReference: paymentId,
      amountCents: amount,
      description: 'Reserva',
      expiresAt: NOW,
      notificationUrl: null,
      payer: {
        email: 'hospede@example.com',
        firstName: 'Joana',
        lastName: 'Lima',
        documentType: 'CPF',
        document: '52998224725',
      },
    });
    mp.approve(pix.id);
    await owner.query(
      `insert into payment (id, tenant_id, reservation_id, kind, method, amount, status,
           provider_payment_id, provider_account_id, provider_status, orphan, created_at)
       values ($1, $2, $3, 'DEPOSIT', 'PIX_MP', $4, 'APPROVED', $5, $6, 'approved', $7, clock_timestamp())`,
      [paymentId, tenantId, reservationId, amount, pix.id, mp.sellerUserId, orphan],
    );
    return { paymentId, mpId: pix.id };
  }
  const { paymentId, mpId } = await payment(3000, orphan);
  const deps = { mp, now: () => NOW };
  const cancel = (expectedRefund = 3000) =>
    cancelReservation(
      manager,
      slug,
      { reservationId, expectedRefund, refundMethod: 'PIX_MP' },
      deps,
    );
  const orphanInput = { paymentId, expectedAmount: 3000 };
  const folio = () => getReservationFolio(manager, slug, code);
  async function refunds() {
    const { rows } = await owner.query<{
      id: string;
      amount: number;
      status: string;
      method: string;
      refund_of_payment_id: string;
      provider_refund_id: string;
      last_error: string | null;
    }>(
      `select id, amount, status, method, refund_of_payment_id, provider_refund_id, last_error
         from payment where reservation_id = $1 and kind = 'REFUND' order by created_at, id`,
      [reservationId],
    );
    return rows;
  }
  return {
    tenantId,
    slug,
    headers,
    manager,
    staff,
    reservationId,
    mp,
    deps,
    payment,
    paymentId,
    mpId,
    cancel,
    orphanInput,
    folio,
    refunds,
  };
}

describe('estornos do Mercado Pago', () => {
  it('grava PENDING antes de chamar o MP com a chave local e atualiza o saldo ao aprovar', async () => {
    const h = await setup();
    const refund = h.mp.refund.bind(h.mp);
    vi.spyOn(h.mp, 'refund').mockImplementationOnce(async (...args) => {
      expect(await h.refunds()).toMatchObject([
        { id: args[2].idempotencyKey, status: 'PENDING', amount: 3000 },
      ]);
      expect((await h.folio()).balance.paid).toBe(3000);
      return refund(...args);
    });
    await h.cancel();
    const [row] = await h.refunds();
    expect(row).toMatchObject({ status: 'APPROVED', refund_of_payment_id: h.paymentId });
    expect(h.mp.callsTo('refund')[0]?.args).toEqual([
      h.mpId,
      { idempotencyKey: row!.id, amountCents: 3000 },
    ]);
    expect((await h.folio()).balance.paid).toBe(0);
    const { rows: audits } = await owner.query(
      'select action from audit_log where tenant_id = $1 and entity_id = $2',
      [h.tenantId, row!.id],
    );
    expect(audits).toContainEqual({ action: 'refund.sent' });
  });

  it('consulta um estorno em processamento pela varredura e mantém o teto enquanto pendente', async () => {
    const h = await setup();
    const send = h.mp.refund.bind(h.mp);
    vi.spyOn(h.mp, 'refund').mockImplementationOnce(async (...args) => {
      const sent = await send(...args);
      return h.mp.setRefundStatus(sent.id, 'in_process');
    });
    await h.cancel();
    const [row] = await h.refunds();
    expect(row!.status).toBe('PENDING');
    expect((await h.folio()).balance.paid).toBe(3000);
    h.mp.setRefundStatus(row!.provider_refund_id, 'approved');
    const onlyHotel = { query: async () => ({ rows: [{ id: h.tenantId }] }) } as OwnerQuery;
    expect(await sweepPayments(onlyHotel, h.deps)).toMatchObject({ refunds: 1, failed: 0 });
    expect((await h.refunds())[0]!.status).toBe('APPROVED');
    expect(h.mp.callsTo('refund')).toHaveLength(1);
  });

  it('recupera indisponibilidade na varredura com a mesma chave', async () => {
    const h = await setup();
    h.mp.failNext('UNAVAILABLE');
    await h.cancel();
    const [row] = await h.refunds();
    expect(row!.status).toBe('PENDING');
    const onlyHotel = { query: async () => ({ rows: [{ id: h.tenantId }] }) } as OwnerQuery;
    await sweepPayments(onlyHotel, h.deps);
    expect((await h.refunds())[0]).toMatchObject({ id: row!.id, status: 'APPROVED' });
    expect(h.mp.callsTo('refund').map((call) => call.args[1])).toEqual([
      { idempotencyKey: row!.id, amountCents: 3000 },
      { idempotencyKey: row!.id, amountCents: 3000 },
    ]);
  });

  it.each(['in_process', 'resposta perdida'] as const)(
    'mantém reservado quando perde a conta após o envio (%s)',
    async (outcome) => {
      const h = await setup(true);
      const send = h.mp.refund.bind(h.mp);
      let providerId = '';
      vi.spyOn(h.mp, 'refund').mockImplementationOnce(async (...args) => {
        const sent = await send(...args);
        providerId = sent.id;
        if (outcome === 'resposta perdida')
          throw new MpError('UNAVAILABLE', 503, 'Resposta perdida');
        return h.mp.setRefundStatus(sent.id, 'in_process');
      });
      await refundOrphan(h.manager, h.slug, h.orphanInput, h.deps);
      const [attempt] = await h.refunds();
      await owner.query("update mp_connection set mp_user_id = 'outra' where tenant_id = $1", [
        h.tenantId,
      ]);
      const onlyHotel = { query: async () => ({ rows: [{ id: h.tenantId }] }) } as OwnerQuery;
      await sweepPayments(onlyHotel, h.deps);
      expect(await h.refunds()).toMatchObject([
        { id: attempt!.id, status: 'PENDING', last_error: expect.stringContaining('Reconecte') },
      ]);
      await expect(refundOrphan(h.manager, h.slug, h.orphanInput, h.deps)).rejects.toBeInstanceOf(
        RefundChangedError,
      );
      await expect(
        registerManualRefund(h.manager, h.slug, { refundPaymentId: attempt!.id, method: 'CASH' }),
      ).rejects.toThrow();

      await owner.query('update mp_connection set mp_user_id = $2 where tenant_id = $1', [
        h.tenantId,
        h.mp.sellerUserId,
      ]);
      h.mp.setRefundStatus(providerId, 'approved');
      await sweepPayments(onlyHotel, h.deps);
      expect(await h.refunds()).toMatchObject([
        { id: attempt!.id, status: 'APPROVED', last_error: null },
      ]);
      expect(h.mp.refunds.size).toBe(1);
    },
  );

  it('retenta um estorno recusado em uma nova linha com nova chave', async () => {
    const h = await setup();
    const send = h.mp.refund.bind(h.mp);
    vi.spyOn(h.mp, 'refund').mockImplementationOnce(async (...args) => {
      const sent = await send(...args);
      h.mp.approve(h.mpId);
      return h.mp.setRefundStatus(sent.id, 'rejected');
    });
    await h.cancel();
    const [failed] = await h.refunds();
    expect(failed).toMatchObject({ status: 'REJECTED', last_error: expect.any(String) });
    await retryRefund(h.manager, h.slug, { refundPaymentId: failed!.id }, h.deps);
    const [, approved] = await h.refunds();
    expect(approved).toMatchObject({ status: 'APPROVED', refund_of_payment_id: h.paymentId });
    expect(approved!.id).not.toBe(failed!.id);
    expect(h.mp.callsTo('refund')[1]?.args[1]).toMatchObject({ idempotencyKey: approved!.id });
  });

  it('registra devolução manual uma única vez mesmo com saldo sobrando em outra origem', async () => {
    const h = await setup(true);
    await h.payment(3000);
    h.mp.failNext('BAD_REQUEST');
    await refundOrphan(h.manager, h.slug, h.orphanInput, h.deps);
    const [failed] = await h.refunds();
    const input = { refundPaymentId: failed!.id, method: 'CASH' as const };
    await registerManualRefund(h.manager, h.slug, input);
    await expect(registerManualRefund(h.manager, h.slug, input)).rejects.toThrow();
    expect(await h.refunds()).toMatchObject([
      { status: 'REJECTED' },
      { status: 'APPROVED', method: 'CASH', refund_of_payment_id: h.paymentId },
    ]);
    expect(await countRefundableOrphans(h.manager, h.slug)).toBe(0);
  });

  it('encaminha um Pix recusado à retentativa explícita mesmo com o botão antigo', async () => {
    const h = await setup(true);
    h.mp.failNext('BAD_REQUEST');
    await refundOrphan(h.manager, h.slug, h.orphanInput, h.deps);
    await expect(refundOrphan(h.manager, h.slug, h.orphanInput, h.deps)).rejects.toBeInstanceOf(
      RefundChangedError,
    );
    expect(h.mp.callsTo('refund')).toHaveLength(1);
    expect(await h.refunds()).toMatchObject([{ status: 'REJECTED' }]);
  });

  it('remove o aviso de Pix sem quarto quando já não há saldo global', async () => {
    const h = await setup(true);
    await cancelReservation(
      h.manager,
      h.slug,
      {
        reservationId: h.reservationId,
        expectedRefund: 3000,
        refundMethod: 'CASH',
      },
      h.deps,
    );
    expect(await countRefundableOrphans(h.manager, h.slug)).toBe(0);
    expect(
      (await h.folio()).payments.find((payment) => payment.id === h.paymentId)?.orphanRefundable,
    ).toBe(0);
  });

  it('duas devoluções do mesmo Pix sem quarto fazem uma única chamada ao MP', async () => {
    const h = await setup(true);
    const orphans = await listRefundableOrphans(h.manager, h.slug);
    expect(orphans.items).toEqual([
      expect.objectContaining({
        paymentId: h.paymentId,
        code: (await h.folio()).code,
        amount: 3000,
        date: expect.any(Date),
      }),
    ]);
    await expect(listRefundableOrphans(await h.staff('front_desk'), h.slug)).rejects.toThrow(
      ForbiddenError,
    );
    expect(await countRefundableOrphans(h.manager, h.slug)).toBe(1);
    await expect(
      refundOrphan(h.manager, h.slug, { ...h.orphanInput, expectedAmount: 100 }, h.deps),
    ).rejects.toMatchObject({ amount: 3000 });
    const send = h.mp.refund.bind(h.mp);
    let release = () => {};
    let received = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      received = resolve;
    });
    vi.spyOn(h.mp, 'refund').mockImplementationOnce(async (...args) => {
      received();
      await gate;
      return send(...args);
    });
    const first = refundOrphan(h.manager, h.slug, h.orphanInput, h.deps);
    try {
      await Promise.race([first, entered]);
      const second = await refundOrphan(h.manager, h.slug, h.orphanInput, h.deps).catch(
        (error: unknown) => error,
      );
      expect(second instanceof RefundExceedsPaidError || second instanceof RefundChangedError).toBe(
        true,
      );
      expect((await h.refunds())[0]!.status).toBe('PENDING');
      const onlyHotel = { query: async () => ({ rows: [{ id: h.tenantId }] }) } as OwnerQuery;
      expect(await sweepPayments(onlyHotel, h.deps)).toMatchObject({ refunds: 0, failed: 0 });
      await expect(
        withTenant(h.tenantId, async (tx) => {
          await lockReservation(tx, h.tenantId, h.reservationId);
          return recordRefund(tx, {
            tenantId: h.tenantId,
            reservationId: h.reservationId,
            userId: 'gerente',
            method: 'CASH',
            amount: 1,
            now: NOW,
          });
        }),
      ).rejects.toBeInstanceOf(RefundExceedsPaidError);
    } finally {
      release();
      await first;
    }
    expect(h.mp.callsTo('refund')).toHaveLength(1);
  });

  it('Pix pago com valor diferente do sinal vira Pix sem quarto e é estornado com o valor recebido (T7-a)', async () => {
    const h = await setup();
    const paymentId = randomUUID();
    const pix = await h.mp.createPix('AT-REFUND', {
      idempotencyKey: paymentId,
      externalReference: paymentId,
      amountCents: 5000,
      description: 'Reserva',
      expiresAt: NOW,
      notificationUrl: null,
      payer: {
        email: 'hospede@example.com',
        firstName: 'Joana',
        lastName: 'Lima',
        documentType: 'CPF',
        document: '52998224725',
      },
    });
    await owner.query(
      `insert into payment (id, tenant_id, reservation_id, kind, method, amount, status,
           provider_payment_id, provider_account_id, created_at)
       values ($1, $2, $3, 'DEPOSIT', 'PIX_MP', 5000, 'PENDING', $4, $5, clock_timestamp())`,
      [paymentId, h.tenantId, h.reservationId, pix.id, h.mp.sellerUserId],
    );
    const approved = h.mp.approve(pix.id);
    h.mp.payments.set(pix.id, { ...approved, amountCents: 4200 });

    expect(await syncMpPayment(h.tenantId, pix.id, h.deps)).toBe('ORPHANED');
    const folio = await h.folio();
    const divergent = folio.payments.find((p) => p.id === paymentId)!;
    expect(divergent).toMatchObject({ status: 'APPROVED', amount: 4200, orphanRefundable: 4200 });
    expect(divergent.canRefundOrphan).toBe(true);
    expect(await countRefundableOrphans(h.manager, h.slug)).toBe(1);

    await refundOrphan(h.manager, h.slug, { paymentId, expectedAmount: 4200 }, h.deps);
    const sent = (await h.refunds()).filter((r) => r.refund_of_payment_id === paymentId);
    expect(sent).toMatchObject([{ amount: 4200, status: 'APPROVED', method: 'PIX_MP' }]);
    expect(h.mp.callsTo('refund')).toHaveLength(1);
    expect(await countRefundableOrphans(h.manager, h.slug)).toBe(0);
  });

  it('distribui do pagamento mais recente para o mais antigo', async () => {
    const h = await setup();
    const newer = await h.payment(2000);
    // created_at tem precisão de milissegundo: sem isso, os dois podem empatar e a ordem
    // cairia no desempate pelo id aleatório.
    await owner.query(
      `update payment set created_at = created_at + interval '1 second' where id = $1`,
      [newer.paymentId],
    );
    await h.cancel(5000);
    expect(h.mp.callsTo('refund').map((call) => call.args[0])).toEqual([newer.mpId, h.mpId]);
    expect(await h.refunds()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          refund_of_payment_id: newer.paymentId,
          amount: 2000,
          status: 'APPROVED',
        }),
        expect.objectContaining({
          refund_of_payment_id: h.paymentId,
          amount: 3000,
          status: 'APPROVED',
        }),
      ]),
    );
  });

  it('recusa uma conta diferente da que recebeu o Pix', async () => {
    const h = await setup();
    await owner.query("update mp_connection set mp_user_id = 'outra' where tenant_id = $1", [
      h.tenantId,
    ]);
    await h.cancel();
    expect(await h.refunds()).toMatchObject([
      {
        status: 'REJECTED',
        last_error: 'Reconecte a conta do MP que recebeu este Pix ou registre a devolução manual',
      },
    ]);
    expect(h.mp.callsTo('refund')).toHaveLength(0);
  });

  it('preserva a credencial renovada se o token anterior responder 401 depois', async () => {
    const h = await setup();
    vi.spyOn(h.mp, 'refund').mockImplementationOnce(async () => {
      await owner.query('update mp_connection set access_token_enc = $2 where tenant_id = $1', [
        h.tenantId,
        sealSecret('AT-RENOVADO'),
      ]);
      throw new MpError('UNAUTHORIZED', 401, 'Token antigo');
    });
    await h.cancel();
    const [failed] = await h.refunds();
    expect(failed!.status).toBe('REJECTED');
    const { rows } = await owner.query('select status from mp_connection where tenant_id = $1', [
      h.tenantId,
    ]);
    expect(rows).toEqual([{ status: 'CONNECTED' }]);
    await retryRefund(h.manager, h.slug, { refundPaymentId: failed!.id }, h.deps);
    expect(h.mp.callsTo('refund')[0]?.accessToken).toBe('AT-RENOVADO');
    expect((await h.refunds())[1]?.status).toBe('APPROVED');
  });

  it('recusa PIX_MP quando o saldo MP é menor que o estorno', async () => {
    const h = await setup();
    await recordDeskPayment(h.headers, h.slug, {
      reservationId: h.reservationId,
      kind: 'BALANCE',
      method: 'CASH',
      amount: 4000,
    });
    expect((await h.folio()).mpRefundable).toBe(3000);
    await expect(h.cancel(7000)).rejects.toBeInstanceOf(RefundExceedsPaidError);
    expect(await h.refunds()).toEqual([]);
  });

  it('executa pela API o estorno aprovado de um pedido da Recepção', async () => {
    const h = await setup();
    const desk = await h.staff('front_desk');
    await cancelReservation(
      desk,
      h.slug,
      { reservationId: h.reservationId, expectedRefund: 3000 },
      h.deps,
    );
    const [request] = (await h.folio()).refundRequests;
    await expect(
      approveRefund(h.manager, h.slug, { requestId: request!.id }, h.deps),
    ).resolves.toMatchObject({ method: 'PIX_MP', amount: 3000 });
    expect(await h.refunds()).toMatchObject([
      { amount: 3000, status: 'APPROVED', method: 'PIX_MP' },
    ]);
    expect(h.mp.callsTo('refund')).toHaveLength(1);
  });

  it('recusa os três comandos quando chamados pela Recepção', async () => {
    const h = await setup(true);
    const desk = await h.staff('front_desk');
    const input = { refundPaymentId: randomUUID() };
    await expect(refundOrphan(desk, h.slug, h.orphanInput, h.deps)).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    await expect(retryRefund(desk, h.slug, input, h.deps)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(
      registerManualRefund(desk, h.slug, { ...input, method: 'CASH' }),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });
});
