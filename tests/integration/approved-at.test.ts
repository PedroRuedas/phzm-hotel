import { randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

process.env.MP_CLIENT_ID = 'app-teste-123';
process.env.MP_CLIENT_SECRET = 'segredo-do-app';
process.env.PAYMENTS_ENCRYPTION_KEY = randomBytes(32).toString('base64');

import { createRoomType } from '@/modules/inventory/inventory';
import { FakeMp } from '@/modules/payments/mp/fake-client';
import { syncMpPayment } from '@/modules/payments/sync';
import { voidFolioItem } from '@/modules/reservations/charges';
import { confirmDeposit } from '@/modules/reservations/deposit';
import { createDeskReservation } from '@/modules/reservations/desk';
import { recordDeskPayment } from '@/modules/reservations/payments';
import { refundCredit } from '@/modules/reservations/refunds';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { db } from '@/server/db/client';
import { sealSecret } from '@/server/security/secrets';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner } from '../setup/factories';

const PASSWORD = 'senha-super-segura';
/** O relógio injetado: diferente do relógio do banco, para provar que é ele que vale. */
const NOW = new Date('2034-02-01T15:00:00.000Z');
const now = () => NOW;
let owner: pg.Client;

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  await owner.end();
  await db.$disconnect();
});

/** Hotel com o MP conectado e uma reserva de total 40000 no `status` pedido. */
async function setup(status: string) {
  const slug = `aprov-${randomUUID().slice(0, 8)}`;
  const { tenantId } = await registerHotel({
    acceptTerms: true,
    ownerName: 'Maria Souza',
    email: `${slug}@example.com`,
    password: PASSWORD,
    hotelName: 'Hotel Teste',
    slug,
  });
  const headers = await signInHeaders(`${slug}@example.com`, PASSWORD);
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
  await owner.query(
    'update reservation set total = 40000, deposit_amount = 10000, status = $2 where id = $1',
    [reservationId, status],
  );
  const mp = new FakeMp();
  await owner.query(
    `insert into mp_connection (tenant_id, mp_user_id, live_mode, access_token_enc,
       expires_at, status, connected_by_user_id, updated_at)
     values ($1, $2, false, $3, '2040-01-01', 'CONNECTED', 'u1', now())`,
    [tenantId, mp.sellerUserId, sealSecret('AT-APROV')],
  );

  /** Pagamento gravado direto (status e método à escolha); devolve o id. */
  async function insertPayment(fields: {
    kind?: string;
    method?: string;
    amount: number;
    status?: string;
    mpId?: string | null;
  }): Promise<string> {
    const id = randomUUID();
    await owner.query(
      `insert into payment (id, tenant_id, reservation_id, kind, method, amount, status,
           provider_payment_id, provider_account_id, provider_status, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, clock_timestamp())`,
      [
        id,
        tenantId,
        reservationId,
        fields.kind ?? 'DEPOSIT',
        fields.method ?? 'CASH',
        fields.amount,
        fields.status ?? 'APPROVED',
        fields.mpId ?? null,
        fields.mpId ? mp.sellerUserId : null,
        fields.mpId ? 'approved' : null,
      ],
    );
    return id;
  }

  /** Pix do MP: o local `PENDING` de `local` centavos e, no MP, um Pix de `remote` centavos. */
  async function pendingPix(local: number, remote = local) {
    const id = randomUUID();
    const pix = await mp.createPix('AT-APROV', {
      idempotencyKey: id,
      externalReference: id,
      amountCents: remote,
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
       values ($1, $2, $3, 'DEPOSIT', 'PIX_MP', $4, 'PENDING', $5, $6, clock_timestamp())`,
      [id, tenantId, reservationId, local, pix.id, mp.sellerUserId],
    );
    return { id, mpId: pix.id };
  }

  async function payment(id: string) {
    const { rows } = await owner.query<{ status: string; approved_at: Date | null }>(
      'select status::text as status, approved_at from payment where id = $1',
      [id],
    );
    return rows[0]!;
  }

  async function paymentsWhere(where: string) {
    const { rows } = await owner.query<{ id: string; status: string; approved_at: Date | null }>(
      `select id, status::text as status, approved_at from payment
        where reservation_id = $1 and ${where} order by created_at, id`,
      [reservationId],
    );
    return rows;
  }

  async function pending() {
    const { rows } = await owner.query<{
      pending_balance: number | null;
      pending_reason: string | null;
    }>('select pending_balance, pending_reason from reservation where id = $1', [reservationId]);
    return rows[0]!;
  }

  async function setPending(amount: number, reason = 'Hóspede volta amanhã para acertar') {
    await owner.query(
      'update reservation set pending_balance = $2, pending_reason = $3 where id = $1',
      [reservationId, amount, reason],
    );
  }

  return {
    slug,
    tenantId,
    headers,
    reservationId,
    mp,
    insertPayment,
    pendingPix,
    payment,
    paymentsWhere,
    pending,
    setPending,
  };
}

describe('approvedAt = o relógio injetado, em todo caminho de aprovação', () => {
  it('pagamento do balcão', async () => {
    const h = await setup('CHECKED_IN');
    const { paymentId } = await recordDeskPayment(
      h.headers,
      h.slug,
      { reservationId: h.reservationId, method: 'CASH', kind: 'BALANCE', amount: 1000 },
      { now },
    );
    expect(await h.payment(paymentId)).toEqual({ status: 'APPROVED', approved_at: NOW });
  });

  it('confirmar o sinal (confirmDeposit)', async () => {
    const h = await setup('PENDING');
    await confirmDeposit(
      h.headers,
      h.slug,
      { reservationId: h.reservationId, method: 'CASH' },
      { now },
    );
    expect(await h.paymentsWhere("kind = 'DEPOSIT'")).toEqual([
      expect.objectContaining({ status: 'APPROVED', approved_at: NOW }),
    ]);
  });

  it('Pix do MP aprovado na sincronização', async () => {
    const h = await setup('PENDING');
    const pix = await h.pendingPix(10000);
    h.mp.approve(pix.mpId);
    expect(await syncMpPayment(h.tenantId, pix.mpId, { now, mp: h.mp })).toBe('CONFIRMED');
    expect(await h.payment(pix.id)).toEqual({ status: 'APPROVED', approved_at: NOW });
  });

  it('Pix do MP que chega com a reserva já encerrada ("Pix sem quarto")', async () => {
    const h = await setup('CHECKED_OUT');
    const pix = await h.pendingPix(10000);
    h.mp.approve(pix.mpId);
    expect(await syncMpPayment(h.tenantId, pix.mpId, { now, mp: h.mp })).toBe('ORPHANED');
    expect(await h.payment(pix.id)).toEqual({ status: 'APPROVED', approved_at: NOW });
  });

  it('Pix do MP pago com valor divergente', async () => {
    const h = await setup('PENDING');
    const pix = await h.pendingPix(10000, 9000);
    h.mp.approve(pix.mpId);
    expect(await syncMpPayment(h.tenantId, pix.mpId, { now, mp: h.mp })).toBe('ORPHANED');
    expect(await h.payment(pix.id)).toEqual({ status: 'APPROVED', approved_at: NOW });
  });

  it('estorno manual (devolver crédito em dinheiro)', async () => {
    const h = await setup('CHECKED_IN');
    await h.insertPayment({ amount: 50000 });
    const { paymentId } = await refundCredit(
      h.headers,
      h.slug,
      { reservationId: h.reservationId, amount: 5000, method: 'CASH' },
      { now },
    );
    expect(await h.payment(paymentId)).toEqual({ status: 'APPROVED', approved_at: NOW });
  });

  it('estorno pelo MP, confirmado pelo provedor', async () => {
    const h = await setup('CHECKED_IN');
    const pix = await h.pendingPix(50000);
    h.mp.approve(pix.mpId);
    await owner.query(
      `update payment set status = 'APPROVED', provider_status = 'approved' where id = $1`,
      [pix.id],
    );
    const { paymentId } = await refundCredit(
      h.headers,
      h.slug,
      {
        reservationId: h.reservationId,
        amount: 5000,
        method: 'PIX_MP',
        sourcePaymentId: pix.id,
      },
      { now, mp: h.mp },
    );
    expect(await h.payment(paymentId)).toEqual({ status: 'APPROVED', approved_at: NOW });
  });
});

describe('pendência acompanha o saldo', () => {
  it('pagamento parcial depois da saída atualiza a pendência; o que zera a encerra', async () => {
    const h = await setup('CHECKED_OUT');
    await h.setPending(40000);
    await recordDeskPayment(
      h.headers,
      h.slug,
      { reservationId: h.reservationId, method: 'CASH', kind: 'BALANCE', amount: 15000 },
      { now },
    );
    expect(await h.pending()).toEqual({
      pending_balance: 25000,
      pending_reason: 'Hóspede volta amanhã para acertar',
    });
    await recordDeskPayment(
      h.headers,
      h.slug,
      { reservationId: h.reservationId, method: 'PIX_MANUAL', kind: 'BALANCE', amount: 25000 },
      { now },
    );
    expect(await h.pending()).toEqual({ pending_balance: null, pending_reason: null });
  });

  it('Pix do MP aprovado que zera o saldo encerra a pendência', async () => {
    const h = await setup('CHECKED_OUT');
    await h.insertPayment({ amount: 30000 });
    await h.setPending(10000);
    const pix = await h.pendingPix(10000);
    h.mp.approve(pix.mpId);
    expect(await syncMpPayment(h.tenantId, pix.mpId, { now, mp: h.mp })).toBe('ORPHANED');
    expect(await h.pending()).toEqual({ pending_balance: null, pending_reason: null });
  });

  it('estornar o consumo que fazia o saldo encerra a pendência', async () => {
    const h = await setup('CHECKED_OUT');
    await h.insertPayment({ amount: 40000 });
    const { rows } = await owner.query<{ id: string }>(
      `insert into folio_item (id, tenant_id, reservation_id, description, quantity, unit_price, amount, created_by)
       values (gen_random_uuid(), $1, $2, 'Frigobar', 1, 2000, 2000, 'u1') returning id`,
      [h.tenantId, h.reservationId],
    );
    await h.setPending(2000);
    await voidFolioItem(
      h.headers,
      h.slug,
      { itemId: rows[0]!.id, reason: 'Lançado na reserva errada' },
      { now },
    );
    expect(await h.pending()).toEqual({ pending_balance: null, pending_reason: null });
  });

  it('sem pendência, nada muda', async () => {
    const h = await setup('CHECKED_OUT');
    await recordDeskPayment(
      h.headers,
      h.slug,
      { reservationId: h.reservationId, method: 'CASH', kind: 'BALANCE', amount: 1000 },
      { now },
    );
    expect(await h.pending()).toEqual({ pending_balance: null, pending_reason: null });
  });
});
