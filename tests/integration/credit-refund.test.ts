import { randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createRoomType } from '@/modules/inventory/inventory';
import { FakeMp } from '@/modules/payments/mp/fake-client';
import { reservationBalance } from '@/modules/reservations/balance';
import { createDeskReservation } from '@/modules/reservations/desk';
import {
  RefundExceedsPaidError,
  creditRefundCeiling,
  pendingRefundsOf,
  refundCredit,
} from '@/modules/reservations/refunds';
import { InvalidTransitionError } from '@/modules/reservations/shared';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { ForbiddenError } from '@/server/auth/errors';
import { db } from '@/server/db/client';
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

/** Reserva em hospedagem: total 40000, consumos 2000 e 50000 pagos (manual ou Pix do MP). */
async function setup(paidVia: 'CASH' | 'PIX_MP' = 'CASH', status = 'CHECKED_IN') {
  const slug = `credito-${randomUUID().slice(0, 8)}`;
  const { tenantId } = await registerHotel({
    acceptTerms: true,
    ownerName: 'Maria Souza',
    email: `${slug}@example.com`,
    password: PASSWORD,
    hotelName: 'Hotel Teste',
    slug,
  });
  const headers = await signInHeaders(`${slug}@example.com`, PASSWORD);
  const frontEmail = `${slug}-front@example.com`;
  const { user } = await getAuth().api.signUpEmail({
    body: { name: 'front', email: frontEmail, password: PASSWORD },
  });
  await owner.query(
    `insert into member (id, organization_id, user_id, role, created_at)
     values (gen_random_uuid(), $1, $2, 'front_desk', now())`,
    [tenantId, user.id],
  );
  const frontDesk = await signInHeaders(frontEmail, PASSWORD);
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
  const { reservationId } = await createDeskReservation(headers, slug, {
    guest: { name: 'Joana Lima' },
    stays: [
      {
        roomId: room.id,
        ratePlanId: plans[0]!.id,
        checkIn: '2034-02-01',
        checkOut: '2034-02-02',
        adults: 2,
      },
    ],
  });
  await owner.query('update reservation set total = 40000, status = $2 where id = $1', [
    reservationId,
    status,
  ]);
  await owner.query(
    `insert into folio_item (id, tenant_id, reservation_id, description, quantity, unit_price, amount, created_by)
     values (gen_random_uuid(), $1, $2, 'Frigobar', 1, 2000, 2000, 'u1')`,
    [tenantId, reservationId],
  );
  const mp = new FakeMp();
  const paymentId = randomUUID();
  let mpId: string | null = null;
  if (paidVia === 'PIX_MP') {
    await owner.query(
      `insert into mp_connection (tenant_id, mp_user_id, live_mode, access_token_enc,
         expires_at, status, connected_by_user_id, updated_at)
       values ($1, $2, false, $3, '2040-01-01', 'CONNECTED', 'u1', now())`,
      [tenantId, mp.sellerUserId, sealSecret('AT-CREDITO')],
    );
    const pix = await mp.createPix('AT-CREDITO', {
      idempotencyKey: paymentId,
      externalReference: paymentId,
      amountCents: 50000,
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
    mpId = pix.id;
  }
  await owner.query(
    `insert into payment (id, tenant_id, reservation_id, kind, method, amount, status,
         provider_payment_id, provider_account_id, provider_status, created_at)
     values ($1, $2, $3, 'DEPOSIT', $4, 50000, 'APPROVED', $5, $6, 'approved', clock_timestamp())`,
    [paymentId, tenantId, reservationId, paidVia, mpId, mpId ? mp.sellerUserId : null],
  );
  const balance = () =>
    withTenant(tenantId, (tx) => reservationBalance(tx, tenantId, reservationId));
  const audit = async () =>
    (
      await owner.query<{ metadata: Record<string, unknown> }>(
        `select metadata from audit_log where tenant_id = $1 and action = 'reservation.credit_refunded'`,
        [tenantId],
      )
    ).rows;
  return { slug, headers, frontDesk, reservationId, mp, mpId, paymentId, balance, audit, tenantId };
}

describe('devolver crédito', () => {
  it('o teto é o que foi pago além de diárias + consumos', async () => {
    const h = await setup();
    const b = await h.balance();
    expect(b).toMatchObject({ total: 40000, extras: 2000, paid: 50000, balance: -8000 });
    expect(creditRefundCeiling(b, 0)).toBe(8000);
    expect(creditRefundCeiling(b, 3000)).toBe(5000);
    expect(creditRefundCeiling(b, 9000)).toBe(0);
    expect(creditRefundCeiling({ total: 100, extras: 0, paid: 50, balance: 50 }, 0)).toBe(0);
    expect(
      pendingRefundsOf([
        { kind: 'REFUND', status: 'PENDING', amount: 300 },
        { kind: 'REFUND', status: 'APPROVED', amount: 100 },
        { kind: 'REFUND', status: 'REJECTED', amount: 50 },
        { kind: 'DEPOSIT', status: 'PENDING', amount: 700 },
      ]),
    ).toBe(300);
  });

  it('recusa passar do crédito e não grava nada', async () => {
    const h = await setup();
    await expect(
      refundCredit(h.headers, h.slug, { reservationId: h.reservationId, amount: 8001 }, {}),
    ).rejects.toBeInstanceOf(RefundExceedsPaidError);
    expect((await h.balance()).paid).toBe(50000);
    expect(await h.audit()).toEqual([]);
  });

  it('devolve o crédito inteiro na mão: saldo zera e o audit só leva valores e ids', async () => {
    const h = await setup();
    const { paymentId } = await refundCredit(
      h.headers,
      h.slug,
      { reservationId: h.reservationId, amount: 8000, method: 'CASH' },
      {},
    );
    expect(paymentId).toEqual(expect.any(String));
    expect((await h.balance()).balance).toBe(0);
    const audit = await h.audit();
    expect(audit).toHaveLength(1);
    expect(audit[0]!.metadata).toMatchObject({
      reservationId: h.reservationId,
      amount: 8000,
      method: 'CASH',
      paymentId,
    });
    expect(JSON.stringify(audit[0]!.metadata)).not.toContain('Joana');
    // Já devolvido: não há mais crédito.
    await expect(
      refundCredit(h.headers, h.slug, { reservationId: h.reservationId, amount: 1 }, {}),
    ).rejects.toBeInstanceOf(RefundExceedsPaidError);
  });

  it('a Recepção não devolve crédito', async () => {
    const h = await setup();
    await expect(
      refundCredit(h.frontDesk, h.slug, { reservationId: h.reservationId, amount: 100 }, {}),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect((await h.balance()).paid).toBe(50000);
  });

  it('reserva confirmada (ainda sem hospedagem) é recusada', async () => {
    const h = await setup('CASH', 'CONFIRMED');
    await expect(
      refundCredit(h.headers, h.slug, { reservationId: h.reservationId, amount: 100 }, {}),
    ).rejects.toBeInstanceOf(InvalidTransitionError);
  });

  it('aceita reserva já encerrada (CHECKED_OUT)', async () => {
    const h = await setup('CASH', 'CHECKED_OUT');
    await refundCredit(
      h.headers,
      h.slug,
      { reservationId: h.reservationId, amount: 500, method: 'PIX_MANUAL' },
      {},
    );
    expect((await h.balance()).balance).toBe(-7500);
  });

  it('crédito de Pix do Mercado Pago volta pelo MP', async () => {
    const h = await setup('PIX_MP');
    await refundCredit(
      h.headers,
      h.slug,
      {
        reservationId: h.reservationId,
        amount: 8000,
        method: 'PIX_MP',
        sourcePaymentId: h.paymentId,
      },
      { mp: h.mp, now: () => NOW },
    );
    const calls = h.mp.callsTo('refund');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args[0]).toBe(h.mpId);
    const { rows } = await owner.query<{ status: string; amount: number }>(
      `select status, amount from payment where reservation_id = $1 and kind = 'REFUND'`,
      [h.reservationId],
    );
    expect(rows).toEqual([{ status: 'APPROVED', amount: 8000 }]);
    expect((await h.balance()).balance).toBe(0);
  });

  it('estorno do MP ainda em processamento já conta: o mesmo crédito não volta duas vezes', async () => {
    const h = await setup('PIX_MP');
    const send = h.mp.refund.bind(h.mp);
    vi.spyOn(h.mp, 'refund').mockImplementationOnce(async (...args) => {
      const sent = await send(...args);
      return h.mp.setRefundStatus(sent.id, 'in_process');
    });
    await refundCredit(
      h.headers,
      h.slug,
      {
        reservationId: h.reservationId,
        amount: 8000,
        method: 'PIX_MP',
        sourcePaymentId: h.paymentId,
      },
      { mp: h.mp, now: () => NOW },
    );
    const refunds = async () =>
      (
        await owner.query<{ status: string; amount: number; method: string }>(
          `select status, amount, method from payment where reservation_id = $1 and kind = 'REFUND'`,
          [h.reservationId],
        )
      ).rows;
    expect(await refunds()).toEqual([{ status: 'PENDING', amount: 8000, method: 'PIX_MP' }]);
    await expect(
      refundCredit(
        h.headers,
        h.slug,
        { reservationId: h.reservationId, amount: 8000, method: 'CASH' },
        { mp: h.mp, now: () => NOW },
      ),
    ).rejects.toBeInstanceOf(RefundExceedsPaidError);
    expect(await refunds()).toHaveLength(1);
    expect(await h.audit()).toHaveLength(1);
  });
});
