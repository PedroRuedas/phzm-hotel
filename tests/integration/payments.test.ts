import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ZodError } from 'zod';

import { createRoomType } from '@/modules/inventory/inventory';
import { reservationBalance } from '@/modules/reservations/balance';
import { cancelReservation } from '@/modules/reservations/change';
import { createDeskReservation } from '@/modules/reservations/desk';
import { recordDeskPayment, type DeskPaymentInput } from '@/modules/reservations/payments';
import { InvalidTransitionError } from '@/modules/reservations/shared';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { ForbiddenError, NotFoundError } from '@/server/auth/errors';
import { db } from '@/server/db/client';
import { withTenant } from '@/server/db/tenant';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner } from '../setup/factories';

const PASSWORD = 'senha-super-segura';
let owner: pg.Client;

interface Hotel {
  tenantId: string;
  userId: string;
  slug: string;
  headers: Headers;
  roomTypeId: string;
  ratePlanId: string;
}

// Slugs `hotel-pay-*` com sufixo aleatório: o banco de teste é compartilhado.
async function hotel(tag: string): Promise<Hotel> {
  const suffix = `pay-${tag}-${randomUUID().slice(0, 6)}`;
  const email = `${suffix}@example.com`;
  const slug = `hotel-${suffix}`;
  const reg = await registerHotel({
    acceptTerms: true,
    ownerName: 'Maria Souza',
    email,
    password: PASSWORD,
    hotelName: `Hotel ${suffix}`,
    slug,
  });
  const headers = await signInHeaders(email, PASSWORD);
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
  return {
    tenantId: reg.tenantId,
    userId: reg.userId,
    slug,
    headers,
    roomTypeId: type.id,
    ratePlanId: rows[0]!.id,
  };
}

/** Reserva de 2 noites a 25000: total 50000. Datas distintas por chamada não são precisas. */
async function reservation(h: Hotel): Promise<{ reservationId: string; code: string }> {
  const roomId = (await createRoomAsOwner(owner, h.tenantId, h.roomTypeId)).id;
  return createDeskReservation(h.headers, h.slug, {
    guest: { name: 'João da Silva' },
    stays: [
      {
        roomId,
        ratePlanId: h.ratePlanId,
        checkIn: '2034-02-10',
        checkOut: '2034-02-12',
        adults: 2,
      },
    ],
  });
}

function balance(h: Hotel, reservationId: string) {
  return withTenant(h.tenantId, (tx) => reservationBalance(tx, h.tenantId, reservationId));
}

/** Pagamento cru pelo owner (ignora RLS): estorno e status que o balcão não grava. */
async function rawPayment(
  h: Hotel,
  reservationId: string,
  kind: string,
  amount: number,
  status: string,
  method = 'PIX_MP',
) {
  await owner.query(
    `insert into payment (id, tenant_id, reservation_id, kind, method, amount, status)
     values (gen_random_uuid(), $1, $2, $3::payment_kind, $4::payment_method, $5, $6::payment_status)`,
    [h.tenantId, reservationId, kind, method, amount, status],
  );
}

async function paymentCount(tenantId: string): Promise<number> {
  const { rows } = await owner.query<{ n: number }>(
    'select count(*)::int as n from payment where tenant_id = $1',
    [tenantId],
  );
  return rows[0]!.n;
}

async function housekeeper(h: Hotel): Promise<Headers> {
  const email = `pay-hk-${randomUUID().slice(0, 6)}@example.com`;
  const res = await getAuth().api.signUpEmail({
    body: { name: 'Camareira', email, password: PASSWORD },
  });
  await owner.query(
    `insert into member (id, organization_id, user_id, role, created_at)
     values (gen_random_uuid(), $1, $2, 'housekeeping', now())`,
    [h.tenantId, res.user.id],
  );
  return signInHeaders(email, PASSWORD);
}

const cash = (reservationId: string, amount: number): DeskPaymentInput => ({
  reservationId,
  method: 'CASH',
  kind: 'DEPOSIT',
  amount,
});

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  await owner.end();
  await db.$disconnect();
});

describe('recordDeskPayment / reservationBalance', () => {
  it('two payments sum into paid; balance = total − paid', async () => {
    const h = await hotel('sum');
    const { reservationId, code } = await reservation(h);
    expect(await balance(h, reservationId)).toEqual({
      total: 50000,
      extras: 0,
      paid: 0,
      balance: 50000,
    });

    const first = await recordDeskPayment(h.headers, h.slug, cash(reservationId, 20000));
    expect(first.overpaid).toBe(false);
    const second = await recordDeskPayment(h.headers, h.slug, {
      reservationId,
      method: 'CARD_DESK',
      kind: 'BALANCE',
      amount: 12500,
    });
    expect(second.overpaid).toBe(false);
    expect(await balance(h, reservationId)).toEqual({
      total: 50000,
      extras: 0,
      paid: 32500,
      balance: 17500,
    });

    const { rows } = await owner.query(
      `select id, kind::text, method::text, amount, status::text, confirmed_by_user_id
         from payment where reservation_id = $1 order by amount desc`,
      [reservationId],
    );
    expect(rows).toEqual([
      {
        id: first.paymentId,
        kind: 'DEPOSIT',
        method: 'CASH',
        amount: 20000,
        status: 'APPROVED',
        confirmed_by_user_id: h.userId,
      },
      {
        id: second.paymentId,
        kind: 'BALANCE',
        method: 'CARD_DESK',
        amount: 12500,
        status: 'APPROVED',
        confirmed_by_user_id: h.userId,
      },
    ]);

    const { rows: audit } = await owner.query(
      `select actor_user_id, entity, entity_id, metadata from audit_log
        where tenant_id = $1 and action = 'payment.recorded' order by created_at`,
      [h.tenantId],
    );
    expect(audit).toHaveLength(2);
    expect(audit[0]).toMatchObject({
      actor_user_id: h.userId,
      entity: 'payment',
      entity_id: first.paymentId,
      metadata: { reservationId, code, amount: 20000, method: 'CASH', kind: 'DEPOSIT' },
    });
  });

  it('amount 0 or negative → ZodError; so do fractions, PIX_MP and REFUND', async () => {
    const h = await hotel('zod');
    const { reservationId } = await reservation(h);
    const bad: DeskPaymentInput[] = [
      cash(reservationId, 0),
      cash(reservationId, -100),
      cash(reservationId, 10.5),
      { ...cash(reservationId, 100), method: 'PIX_MP' as 'CASH' },
      { ...cash(reservationId, 100), kind: 'REFUND' as 'DEPOSIT' },
      { ...cash(reservationId, 100), reservationId: 'nao-e-uuid' },
    ];
    for (const input of bad) {
      await expect(recordDeskPayment(h.headers, h.slug, input)).rejects.toBeInstanceOf(ZodError);
    }
    expect(await paymentCount(h.tenantId)).toBe(0);
  });

  it('payment on cancelled reservation → InvalidTransitionError (also EXPIRED)', async () => {
    const h = await hotel('cancel');
    const { reservationId } = await reservation(h);
    await cancelReservation(h.headers, h.slug, { reservationId });
    await expect(
      recordDeskPayment(h.headers, h.slug, cash(reservationId, 1000)),
    ).rejects.toBeInstanceOf(InvalidTransitionError);

    await owner.query(`update reservation set status = 'EXPIRED' where id = $1`, [reservationId]);
    await expect(
      recordDeskPayment(h.headers, h.slug, cash(reservationId, 1000)),
    ).rejects.toBeInstanceOf(InvalidTransitionError);
    expect(await paymentCount(h.tenantId)).toBe(0);
  });

  it('PENDING refuses a desk payment: money enters only through "Confirmar recebimento do sinal"', async () => {
    const h = await hotel('pending');
    const { reservationId } = await reservation(h);
    await owner.query(`update reservation set status = 'PENDING' where id = $1`, [reservationId]);
    const attempt = recordDeskPayment(h.headers, h.slug, cash(reservationId, 1000));
    await expect(attempt).rejects.toBeInstanceOf(InvalidTransitionError);
    await expect(attempt).rejects.toThrow(/Confirmar recebimento do sinal/);
    expect(await paymentCount(h.tenantId)).toBe(0);
  });

  it('CHECKED_IN, CHECKED_OUT and NO_SHOW accept payments', async () => {
    const h = await hotel('states');
    const { reservationId } = await reservation(h);
    for (const status of ['CHECKED_IN', 'CHECKED_OUT', 'NO_SHOW']) {
      await owner.query(`update reservation set status = $2::reservation_status where id = $1`, [
        reservationId,
        status,
      ]);
      await recordDeskPayment(h.headers, h.slug, { ...cash(reservationId, 1000), kind: 'EXTRA' });
    }
    expect(await balance(h, reservationId)).toMatchObject({ paid: 3000 });
  });

  it("isolation: B cannot record on A's reservation → NotFoundError", async () => {
    const a = await hotel('iso-a');
    const b = await hotel('iso-b');
    const { reservationId } = await reservation(a);
    await expect(
      recordDeskPayment(b.headers, b.slug, cash(reservationId, 1000)),
    ).rejects.toBeInstanceOf(NotFoundError);
    // Nem com o tenantId de B a leitura do saldo enxerga a reserva de A.
    await expect(balance(b, reservationId)).rejects.toBeInstanceOf(NotFoundError);
    expect(await paymentCount(a.tenantId)).toBe(0);
    expect(await paymentCount(b.tenantId)).toBe(0);
  });

  it('overpayment is accepted and flagged overpaid: true', async () => {
    const h = await hotel('over');
    const { reservationId } = await reservation(h);
    // Exatamente o total: quitado, não excedido.
    expect((await recordDeskPayment(h.headers, h.slug, cash(reservationId, 50000))).overpaid).toBe(
      false,
    );
    const extra = await recordDeskPayment(h.headers, h.slug, cash(reservationId, 1));
    expect(extra.overpaid).toBe(true);
    expect(await balance(h, reservationId)).toEqual({
      total: 50000,
      extras: 0,
      paid: 50001,
      balance: -1,
    });
  });

  it('housekeeping → ForbiddenError, nothing persisted', async () => {
    const h = await hotel('hk');
    const { reservationId } = await reservation(h);
    const hk = await housekeeper(h);
    await expect(recordDeskPayment(hk, h.slug, cash(reservationId, 1000))).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    expect(await paymentCount(h.tenantId)).toBe(0);
  });

  it('an APPROVED REFUND reduces paid', async () => {
    const h = await hotel('refund');
    const { reservationId } = await reservation(h);
    await recordDeskPayment(h.headers, h.slug, cash(reservationId, 30000));
    await rawPayment(h, reservationId, 'REFUND', 10000, 'APPROVED');
    expect(await balance(h, reservationId)).toEqual({
      total: 50000,
      extras: 0,
      paid: 20000,
      balance: 30000,
    });
  });

  it('payments not APPROVED are ignored', async () => {
    const h = await hotel('status');
    const { reservationId } = await reservation(h);
    await recordDeskPayment(h.headers, h.slug, cash(reservationId, 5000));
    for (const status of ['PENDING', 'REJECTED', 'EXPIRED', 'REFUNDED']) {
      await rawPayment(h, reservationId, 'DEPOSIT', 7000, status);
    }
    await rawPayment(h, reservationId, 'REFUND', 3000, 'PENDING');
    expect(await balance(h, reservationId)).toEqual({
      total: 50000,
      extras: 0,
      paid: 5000,
      balance: 45000,
    });
  });
});
