import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createRoomType } from '@/modules/inventory/inventory';
import { CANCELLATION_TEMPLATES } from '@/modules/rates/policy';
import { reservationBalance } from '@/modules/reservations/balance';
import { cancelReservation } from '@/modules/reservations/change';
import { createDeskReservation } from '@/modules/reservations/desk';
import { recordDeskPayment } from '@/modules/reservations/payments';
import {
  RefundChangedError,
  RefundExceedsPaidError,
  RefundRequestDecidedError,
  approveRefund,
  listPendingRefunds,
  previewCancellation,
  recordRefund,
  rejectRefund,
} from '@/modules/reservations/refunds';
import { InvalidTransitionError } from '@/modules/reservations/shared';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { ForbiddenError } from '@/server/auth/errors';
import { db } from '@/server/db/client';
import { withTenant } from '@/server/db/tenant';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner } from '../setup/factories';

const PASSWORD = 'senha-super-segura';
let owner: pg.Client;

interface Hotel {
  tenantId: string;
  slug: string;
  /** Dono (quem registrou o hotel). */
  headers: Headers;
  manager: Headers;
  managerId: string;
  desk: Headers;
  deskId: string;
  roomTypeId: string;
  ratePlanId: string;
}

async function member(tenantId: string, tag: string, role: string) {
  const email = `${tag}@example.com`;
  const res = await getAuth().api.signUpEmail({ body: { name: tag, email, password: PASSWORD } });
  await owner.query(
    `insert into member (id, organization_id, user_id, role, created_at)
     values (gen_random_uuid(), $1, $2, $3, now())`,
    [tenantId, res.user.id, role],
  );
  return { headers: await signInHeaders(email, PASSWORD), userId: res.user.id };
}

// Slugs `hotel-ref-*` com sufixo aleatório: o banco de teste é compartilhado.
async function hotel(tag: string): Promise<Hotel> {
  const suffix = `ref-${tag}-${randomUUID().slice(0, 6)}`;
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
  const manager = await member(reg.tenantId, `${suffix}-gerente`, 'manager');
  const desk = await member(reg.tenantId, `${suffix}-recepcao`, 'front_desk');
  return {
    tenantId: reg.tenantId,
    slug,
    headers,
    manager: manager.headers,
    managerId: manager.userId,
    desk: desk.headers,
    deskId: desk.userId,
    roomTypeId: type.id,
    ratePlanId: rows[0]!.id,
  };
}

const MODERATE = CANCELLATION_TEMPLATES.MODERATE; // {7, 50}

/**
 * Reserva CONFIRMED de 2 noites (total 50000) com a política `policy` gravada no snapshot e
 * `paid` centavos pagos em Pix conferido no balcão.
 */
async function booked(
  h: Hotel,
  opts: {
    checkIn?: string;
    checkOut?: string;
    policy?: object;
    paid?: number;
    createdAt?: Date;
  } = {},
) {
  const roomId = (await createRoomAsOwner(owner, h.tenantId, h.roomTypeId)).id;
  const { reservationId } = await createDeskReservation(
    h.headers,
    h.slug,
    {
      guest: { name: 'João da Silva' },
      stays: [
        {
          roomId,
          ratePlanId: h.ratePlanId,
          checkIn: opts.checkIn ?? '2034-02-10',
          checkOut: opts.checkOut ?? '2034-02-12',
          adults: 2,
        },
      ],
    },
    { now: () => opts.createdAt ?? new Date('2034-01-01T12:00:00Z') },
  );
  await owner.query('update reservation set policy_snapshot = $2 where id = $1', [
    reservationId,
    JSON.stringify(opts.policy ?? MODERATE),
  ]);
  const paid = opts.paid ?? 3000;
  if (paid > 0) {
    await recordDeskPayment(h.headers, h.slug, {
      reservationId,
      method: 'PIX_MANUAL',
      kind: 'DEPOSIT',
      amount: paid,
    });
  }
  return { reservationId, roomId };
}

/** 15:00 de São Paulo, `days` dias antes de 10/02/2034. */
function daysBefore(days: number): Date {
  const d = new Date('2034-02-10T18:00:00Z');
  d.setUTCDate(d.getUTCDate() - days);
  return d;
}

async function state(reservationId: string) {
  const r = await owner.query<{ status: string; cancelled_at: Date | null }>(
    'select status::text as status, cancelled_at from reservation where id = $1',
    [reservationId],
  );
  const occ = await owner.query<{ active: boolean }>(
    `select o.active from room_occupancy o join stay s on s.id = o.stay_id
      where s.reservation_id = $1`,
    [reservationId],
  );
  const refunds = await owner.query<{
    amount: number;
    method: string;
    status: string;
    confirmed_by_user_id: string | null;
  }>(
    `select amount, method::text as method, status::text as status, confirmed_by_user_id
       from payment where reservation_id = $1 and kind = 'REFUND' order by created_at`,
    [reservationId],
  );
  const requests = await owner.query<{
    id: string;
    amount: number;
    status: string;
    reason: string;
    requested_by_user_id: string;
    decided_by_user_id: string | null;
    decided_at: Date | null;
    by_hotel: boolean;
    pct: number | null;
    decision_reason: string | null;
  }>(
    `select id, amount, status::text as status, reason, requested_by_user_id,
            decided_by_user_id, decided_at, by_hotel, pct, decision_reason
       from refund_request where reservation_id = $1 order by created_at`,
    [reservationId],
  );
  return {
    status: r.rows[0]!.status,
    cancelledAt: r.rows[0]!.cancelled_at,
    occupancies: occ.rows.map((o) => o.active),
    refunds: refunds.rows,
    requests: requests.rows,
  };
}

async function audits(tenantId: string, action: string) {
  const { rows } = await owner.query<{ actor_user_id: string; metadata: Record<string, unknown> }>(
    'select actor_user_id, metadata from audit_log where tenant_id = $1 and action = $2 order by created_at',
    [tenantId, action],
  );
  return rows;
}

async function balance(h: Hotel, reservationId: string) {
  return withTenant(h.tenantId, (tx) => reservationBalance(tx, h.tenantId, reservationId));
}

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  await owner.end();
  await db.$disconnect();
});

describe('previewCancellation', () => {
  it('mostra o pago e o reembolso pela política, sem gravar nada', async () => {
    const h = await hotel('prev');
    const { reservationId } = await booked(h);
    const now = () => daysBefore(3);
    expect(
      await previewCancellation(h.desk, h.slug, { reservationId, byHotel: false }, { now }),
    ).toEqual({ paid: 3000, refund: { amount: 1500, pct: 50, free: false } });
    expect(
      await previewCancellation(h.desk, h.slug, { reservationId, byHotel: true }, { now }),
    ).toEqual({ paid: 3000, refund: { amount: 3000, pct: 100, free: true } });
    const after = await state(reservationId);
    expect(after.status).toBe('CONFIRMED');
    expect(after.refunds).toEqual([]);
  });

  it('Review Focus 4: 23:30 de 08/03 em São Paulo ainda é 08/03 (7 dias antes de 15/03)', async () => {
    const h = await hotel('fuso');
    const { reservationId } = await booked(h, {
      checkIn: '2026-03-15',
      checkOut: '2026-03-17',
      createdAt: new Date('2026-03-01T12:00:00Z'),
    });
    // 02:30Z de 09/03 = 23:30 de 08/03 em São Paulo: 7 dias antes, ainda grátis.
    const localEve = () => new Date('2026-03-09T02:30:00Z');
    expect(
      await previewCancellation(
        h.manager,
        h.slug,
        { reservationId, byHotel: false },
        { now: localEve },
      ),
    ).toEqual({ paid: 3000, refund: { amount: 3000, pct: 100, free: true } });
    // Uma hora depois já é 09/03 local: 6 dias antes, 50%.
    expect(
      await previewCancellation(
        h.manager,
        h.slug,
        { reservationId, byHotel: false },
        { now: () => new Date('2026-03-09T03:30:00Z') },
      ),
    ).toMatchObject({ refund: { amount: 1500, pct: 50 } });

    await cancelReservation(
      h.manager,
      h.slug,
      { reservationId, expectedRefund: 3000 },
      { now: localEve },
    );
    expect((await state(reservationId)).refunds).toMatchObject([{ amount: 3000 }]);
  });

  it('camareira não vê a prévia (ForbiddenError)', async () => {
    const h = await hotel('prev-hk');
    const { reservationId } = await booked(h);
    const hk = await member(h.tenantId, `ref-hk-${randomUUID().slice(0, 6)}`, 'housekeeping');
    await expect(
      previewCancellation(hk.headers, h.slug, { reservationId, byHotel: false }),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe('cancelReservation com reembolso', () => {
  it('Gerente, Moderada, 10 dias antes, pago 3000: estorno de 3000 gravado e saldo certo', async () => {
    const h = await hotel('g10');
    const { reservationId } = await booked(h);
    const result = await cancelReservation(
      h.manager,
      h.slug,
      { reservationId, reason: 'Mudou de planos', expectedRefund: 3000 },
      { now: () => daysBefore(10) },
    );
    expect(result).toEqual({ refundAmount: 3000, refund: 'recorded' });

    const after = await state(reservationId);
    expect(after.status).toBe('CANCELLED');
    expect(after.cancelledAt!.toISOString()).toBe(daysBefore(10).toISOString());
    expect(after.occupancies).toEqual([false]);
    expect(after.refunds).toEqual([
      { amount: 3000, method: 'PIX_MANUAL', status: 'APPROVED', confirmed_by_user_id: h.managerId },
    ]);
    expect(after.requests).toEqual([]);
    expect(await balance(h, reservationId)).toEqual({
      total: 50000,
      extras: 0,
      paid: 0,
      balance: 50000,
    });

    const [cancelled] = await audits(h.tenantId, 'reservation.cancelled');
    expect(cancelled!.metadata).toMatchObject({
      refundAmount: 3000,
      byHotel: false,
      reason: 'Mudou de planos',
      from: 'CONFIRMED',
    });
  });

  it('Gerente, 3 dias antes: 1500', async () => {
    const h = await hotel('g3');
    const { reservationId } = await booked(h);
    const result = await cancelReservation(
      h.manager,
      h.slug,
      { reservationId, expectedRefund: 1500 },
      { now: () => daysBefore(3) },
    );
    expect(result).toEqual({ refundAmount: 1500, refund: 'recorded' });
    expect((await state(reservationId)).refunds).toMatchObject([{ amount: 1500 }]);
    expect(await balance(h, reservationId)).toEqual({
      total: 50000,
      extras: 0,
      paid: 1500,
      balance: 48500,
    });
  });

  it('o método do estorno, sem escolha, é o do maior pagamento aprovado', async () => {
    const h = await hotel('metodo');
    const { reservationId } = await booked(h, { paid: 1000 });
    await recordDeskPayment(h.headers, h.slug, {
      reservationId,
      method: 'TRANSFER',
      kind: 'BALANCE',
      amount: 2000,
    });
    await cancelReservation(
      h.headers,
      h.slug,
      { reservationId, expectedRefund: 3000 },
      { now: () => daysBefore(10) },
    );
    expect((await state(reservationId)).refunds).toMatchObject([
      { amount: 3000, method: 'TRANSFER' },
    ]);
  });

  it('o método escolhido vale', async () => {
    const h = await hotel('metodo-esc');
    const { reservationId } = await booked(h);
    await cancelReservation(
      h.manager,
      h.slug,
      { reservationId, refundMethod: 'CASH', expectedRefund: 3000 },
      { now: () => daysBefore(10) },
    );
    expect((await state(reservationId)).refunds).toMatchObject([{ method: 'CASH' }]);
  });

  it('byHotel devolve 100% mesmo em Não reembolsável', async () => {
    const h = await hotel('hotel');
    const { reservationId } = await booked(h, { policy: CANCELLATION_TEMPLATES.NON_REFUNDABLE });
    const result = await cancelReservation(
      h.manager,
      h.slug,
      { reservationId, byHotel: true, expectedRefund: 3000 },
      { now: () => daysBefore(1) },
    );
    expect(result).toEqual({ refundAmount: 3000, refund: 'recorded' });
    const [cancelled] = await audits(h.tenantId, 'reservation.cancelled');
    expect(cancelled!.metadata).toMatchObject({ refundAmount: 3000, byHotel: true });
  });

  it('Não reembolsável, pelo hóspede (confirmado na ficha): cancela sem estorno', async () => {
    const h = await hotel('nr');
    const { reservationId } = await booked(h, { policy: CANCELLATION_TEMPLATES.NON_REFUNDABLE });
    const result = await cancelReservation(
      h.desk,
      h.slug,
      { reservationId, expectedRefund: 0 },
      { now: () => daysBefore(30) },
    );
    expect(result).toEqual({ refundAmount: 0, refund: 'none' });
    const after = await state(reservationId);
    expect(after).toMatchObject({ status: 'CANCELLED', refunds: [], requests: [] });
  });

  it('sem nada pago, só cancela', async () => {
    const h = await hotel('zero');
    const { reservationId } = await booked(h, { paid: 0 });
    const result = await cancelReservation(h.desk, h.slug, { reservationId });
    expect(result).toEqual({ refundAmount: 0, refund: 'none' });
    const after = await state(reservationId);
    expect(after).toMatchObject({ status: 'CANCELLED', occupancies: [false], refunds: [] });
    expect(after.requests).toEqual([]);
    const [cancelled] = await audits(h.tenantId, 'reservation.cancelled');
    expect(cancelled!.metadata).toMatchObject({ refundAmount: 0, byHotel: false });
  });

  it('cancelar duas vezes ao mesmo tempo grava um estorno só', async () => {
    const h = await hotel('dup');
    const { reservationId } = await booked(h);
    const now = () => daysBefore(10);
    const results = await Promise.allSettled([
      cancelReservation(h.manager, h.slug, { reservationId, expectedRefund: 3000 }, { now }),
      cancelReservation(h.headers, h.slug, { reservationId, expectedRefund: 3000 }, { now }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const failed = results.find((r) => r.status === 'rejected');
    expect((failed as PromiseRejectedResult).reason).toBeInstanceOf(InvalidTransitionError);
    expect((await state(reservationId)).refunds).toHaveLength(1);
  });
});

describe('solicitação de reembolso pela Recepção', () => {
  it('cria a solicitação PENDING, cancela e libera; o Gerente aprova e o estorno é gravado', async () => {
    const h = await hotel('req');
    const { reservationId } = await booked(h);
    const result = await cancelReservation(
      h.desk,
      h.slug,
      { reservationId, reason: 'Doença na família', refundMethod: 'CASH', expectedRefund: 1500 },
      { now: () => daysBefore(3) },
    );
    expect(result).toEqual({ refundAmount: 1500, refund: 'requested' });

    const cancelled = await state(reservationId);
    expect(cancelled.status).toBe('CANCELLED');
    expect(cancelled.occupancies).toEqual([false]);
    expect(cancelled.refunds).toEqual([]);
    expect(cancelled.requests).toMatchObject([
      {
        amount: 1500,
        status: 'PENDING',
        reason: 'Doença na família',
        requested_by_user_id: h.deskId,
        decided_by_user_id: null,
        by_hotel: false,
        pct: 50,
        decision_reason: null,
      },
    ]);
    // O dinheiro ainda não saiu.
    expect(await balance(h, reservationId)).toMatchObject({ paid: 3000 });
    const requestId = cancelled.requests[0]!.id;
    const [requested] = await audits(h.tenantId, 'refund.requested');
    expect(requested).toMatchObject({
      actor_user_id: h.deskId,
      metadata: { requestId, amount: 1500 },
    });

    const pending = await listPendingRefunds(h.manager, h.slug);
    expect(pending.total).toBe(1);
    expect(pending.items).toMatchObject([
      { requestId, amount: 1500, guestName: 'João da Silva', byHotel: false, pct: 50 },
    ]);

    const decidedAt = new Date('2034-02-08T12:00:00Z');
    await approveRefund(
      h.manager,
      h.slug,
      { requestId, method: 'PIX_MANUAL' },
      { now: () => decidedAt },
    );
    const approved = await state(reservationId);
    expect(approved.refunds).toEqual([
      { amount: 1500, method: 'PIX_MANUAL', status: 'APPROVED', confirmed_by_user_id: h.managerId },
    ]);
    expect(approved.requests).toMatchObject([
      { status: 'APPROVED', decided_by_user_id: h.managerId, decided_at: decidedAt },
    ]);
    expect(await balance(h, reservationId)).toMatchObject({ paid: 1500 });
    const [audit] = await audits(h.tenantId, 'refund.approved');
    expect(audit).toMatchObject({
      actor_user_id: h.managerId,
      metadata: { requestId, amount: 1500, method: 'PIX_MANUAL' },
    });
    expect(await listPendingRefunds(h.manager, h.slug)).toEqual({ items: [], total: 0 });
  });

  it('aprovar sem método usa o do maior pagamento aprovado', async () => {
    const h = await hotel('req-met');
    const { reservationId } = await booked(h);
    await cancelReservation(
      h.desk,
      h.slug,
      { reservationId, expectedRefund: 3000 },
      { now: () => daysBefore(10) },
    );
    const [request] = (await state(reservationId)).requests;
    await approveRefund(h.headers, h.slug, { requestId: request!.id });
    expect((await state(reservationId)).refunds).toMatchObject([
      { amount: 3000, method: 'PIX_MANUAL' },
    ]);
  });

  it('aprovar duas vezes (mesmo ao mesmo tempo) grava um estorno só', async () => {
    const h = await hotel('req-dup');
    const { reservationId } = await booked(h);
    await cancelReservation(
      h.desk,
      h.slug,
      { reservationId, expectedRefund: 3000 },
      { now: () => daysBefore(10) },
    );
    const requestId = (await state(reservationId)).requests[0]!.id;
    const results = await Promise.allSettled([
      approveRefund(h.manager, h.slug, { requestId, method: 'CASH' }),
      approveRefund(h.headers, h.slug, { requestId, method: 'CASH' }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const failed = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(failed.reason).toBeInstanceOf(RefundRequestDecidedError);
    await expect(
      approveRefund(h.manager, h.slug, { requestId, method: 'CASH' }),
    ).rejects.toBeInstanceOf(RefundRequestDecidedError);
    expect((await state(reservationId)).refunds).toHaveLength(1);
    expect(await audits(h.tenantId, 'refund.approved')).toHaveLength(1);
  });

  it('rejeitar: sem pagamento, solicitação REJECTED e audit com o motivo', async () => {
    const h = await hotel('rej');
    const { reservationId } = await booked(h);
    await cancelReservation(
      h.desk,
      h.slug,
      { reservationId, expectedRefund: 1500 },
      { now: () => daysBefore(3) },
    );
    const requestId = (await state(reservationId)).requests[0]!.id;
    await rejectRefund(h.manager, h.slug, { requestId, reason: 'Hóspede remarcou a estadia' });

    const after = await state(reservationId);
    expect(after.refunds).toEqual([]);
    expect(after.requests).toMatchObject([
      {
        status: 'REJECTED',
        decided_by_user_id: h.managerId,
        decision_reason: 'Hóspede remarcou a estadia',
      },
    ]);
    expect(await balance(h, reservationId)).toMatchObject({ paid: 3000 });
    const [audit] = await audits(h.tenantId, 'refund.rejected');
    expect(audit!.metadata).toMatchObject({
      requestId,
      amount: 1500,
      reason: 'Hóspede remarcou a estadia',
    });
    // Rejeitada não volta a ser decidida.
    await expect(approveRefund(h.manager, h.slug, { requestId })).rejects.toBeInstanceOf(
      RefundRequestDecidedError,
    );
    expect((await state(reservationId)).refunds).toEqual([]);
  });

  it('a Recepção não aprova, não rejeita nem lista (ForbiddenError)', async () => {
    const h = await hotel('req-403');
    const { reservationId } = await booked(h);
    await cancelReservation(
      h.desk,
      h.slug,
      { reservationId, expectedRefund: 1500 },
      { now: () => daysBefore(3) },
    );
    const requestId = (await state(reservationId)).requests[0]!.id;
    await expect(approveRefund(h.desk, h.slug, { requestId })).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    await expect(rejectRefund(h.desk, h.slug, { requestId, reason: 'Não' })).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    await expect(listPendingRefunds(h.desk, h.slug)).rejects.toBeInstanceOf(ForbiddenError);
    expect((await state(reservationId)).requests).toMatchObject([{ status: 'PENDING' }]);
  });

  it('solicitação de outro hotel não é encontrada', async () => {
    const a = await hotel('iso-a');
    const b = await hotel('iso-b');
    const { reservationId } = await booked(a);
    await cancelReservation(
      a.desk,
      a.slug,
      { reservationId, expectedRefund: 1500 },
      { now: () => daysBefore(3) },
    );
    const requestId = (await state(reservationId)).requests[0]!.id;
    await expect(approveRefund(b.manager, b.slug, { requestId })).rejects.toThrow();
    expect((await state(reservationId)).refunds).toEqual([]);
  });
});

describe('reembolso confirmado na tela (expectedRefund)', () => {
  /** Nada gravado: reserva intacta, quarto ocupado, sem estorno, pedido ou audit. */
  async function expectUntouched(h: Hotel, reservationId: string) {
    const after = await state(reservationId);
    expect(after).toMatchObject({
      status: 'CONFIRMED',
      cancelledAt: null,
      occupancies: [true],
      refunds: [],
      requests: [],
    });
    expect(await audits(h.tenantId, 'reservation.cancelled')).toEqual([]);
    expect(await audits(h.tenantId, 'refund.requested')).toEqual([]);
  }

  it('valor diferente do calculado: RefundChangedError e nada gravado (Gerente e Recepção)', async () => {
    const h = await hotel('changed');
    const { reservationId } = await booked(h);
    const now = () => daysBefore(3); // 1500
    for (const who of [h.manager, h.desk]) {
      const error = await cancelReservation(
        who,
        h.slug,
        { reservationId, expectedRefund: 3000 },
        { now },
      ).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(RefundChangedError);
      expect((error as RefundChangedError).amount).toBe(1500);
      expect((error as Error).message).toMatch(
        /^O reembolso desta reserva é de R\$\s15,00\. Confira o valor na ficha e confirme de novo\.$/,
      );
    }
    await expectUntouched(h, reservationId);
  });

  it('reserva paga sem expectedRefund (como o mapa manda) é recusada', async () => {
    const h = await hotel('sem-valor');
    const { reservationId } = await booked(h);
    await expect(
      cancelReservation(h.manager, h.slug, { reservationId }, { now: () => daysBefore(10) }),
    ).rejects.toBeInstanceOf(RefundChangedError);
    await expect(
      cancelReservation(h.desk, h.slug, { reservationId }, { now: () => daysBefore(10) }),
    ).rejects.toBeInstanceOf(RefundChangedError);
    await expectUntouched(h, reservationId);
  });

  it('reserva paga Não reembolsável sem expectedRefund (mapa) é recusada: o dinheiro não some calado', async () => {
    const h = await hotel('mapa-nr');
    const { reservationId } = await booked(h, { policy: CANCELLATION_TEMPLATES.NON_REFUNDABLE });
    const error = await cancelReservation(
      h.manager,
      h.slug,
      { reservationId },
      { now: () => daysBefore(10) },
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RefundChangedError);
    expect((error as RefundChangedError).amount).toBe(0);
    await expectUntouched(h, reservationId);
  });

  it('reserva sem nada pago sem expectedRefund (mapa) ainda cancela', async () => {
    const h = await hotel('mapa-zero');
    const { reservationId } = await booked(h, {
      paid: 0,
      policy: CANCELLATION_TEMPLATES.NON_REFUNDABLE,
    });
    const result = await cancelReservation(h.desk, h.slug, { reservationId });
    expect(result).toEqual({ refundAmount: 0, refund: 'none' });
    expect((await state(reservationId)).status).toBe('CANCELLED');
  });

  it('valor confirmado mas o calculado caiu para 0: recusa e nada gravado', async () => {
    const h = await hotel('caiu-zero');
    const { reservationId } = await booked(h, { policy: CANCELLATION_TEMPLATES.NON_REFUNDABLE });
    const error = await cancelReservation(
      h.manager,
      h.slug,
      { reservationId, expectedRefund: 3000 },
      { now: () => daysBefore(10) },
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RefundChangedError);
    expect((error as RefundChangedError).amount).toBe(0);
    await expectUntouched(h, reservationId);
  });

  it('byHotel muda o valor: o confirmado pelo hóspede não vale para o hotel', async () => {
    const h = await hotel('toggle');
    const { reservationId } = await booked(h);
    await expect(
      cancelReservation(
        h.manager,
        h.slug,
        { reservationId, byHotel: true, expectedRefund: 1500 },
        { now: () => daysBefore(3) },
      ),
    ).rejects.toBeInstanceOf(RefundChangedError);
    await expectUntouched(h, reservationId);
  });
});

describe('como o reembolso foi decidido fica gravado', () => {
  it('pedido pelo hotel guarda by_hotel e 100%; a lista mostra', async () => {
    const h = await hotel('req-hotel');
    const { reservationId } = await booked(h);
    await cancelReservation(
      h.desk,
      h.slug,
      { reservationId, byHotel: true, expectedRefund: 3000 },
      { now: () => daysBefore(3) },
    );
    expect((await state(reservationId)).requests).toMatchObject([
      { amount: 3000, by_hotel: true, pct: 100, reason: 'Cancelado pelo hotel' },
    ]);
    expect((await listPendingRefunds(h.manager, h.slug)).items).toMatchObject([
      { amount: 3000, byHotel: true, pct: 100 },
    ]);
  });

  it('política ilegível: trata como Não reembolsável e marca policyUnreadable no audit', async () => {
    const h = await hotel('ilegivel');
    const { reservationId } = await booked(h, { policy: { kind: 'QUALQUER' } });
    const result = await cancelReservation(
      h.manager,
      h.slug,
      { reservationId, expectedRefund: 0 },
      { now: () => daysBefore(30) },
    );
    expect(result).toEqual({ refundAmount: 0, refund: 'none' });
    const [cancelled] = await audits(h.tenantId, 'reservation.cancelled');
    expect(cancelled!.metadata).toMatchObject({ refundAmount: 0, policyUnreadable: true });
  });

  it('política legível: sem policyUnreadable no audit', async () => {
    const h = await hotel('legivel');
    const { reservationId } = await booked(h, { paid: 0 });
    await cancelReservation(h.manager, h.slug, { reservationId });
    const [cancelled] = await audits(h.tenantId, 'reservation.cancelled');
    expect(cancelled!.metadata).not.toHaveProperty('policyUnreadable');
  });
});

describe('corridas e travas', () => {
  it('aprovar e recusar ao mesmo tempo: um vence, o outro recebe RefundRequestDecidedError', async () => {
    const h = await hotel('apr-rej');
    const { reservationId } = await booked(h);
    await cancelReservation(
      h.desk,
      h.slug,
      { reservationId, expectedRefund: 3000 },
      { now: () => daysBefore(10) },
    );
    const requestId = (await state(reservationId)).requests[0]!.id;
    const results = await Promise.allSettled([
      approveRefund(h.manager, h.slug, { requestId, method: 'CASH' }),
      rejectRefund(h.headers, h.slug, { requestId, reason: 'Remarcou' }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const failed = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(failed.reason).toBeInstanceOf(RefundRequestDecidedError);
    const after = await state(reservationId);
    const approved = results[0].status === 'fulfilled';
    expect(after.requests[0]!.status).toBe(approved ? 'APPROVED' : 'REJECTED');
    expect(after.refunds).toHaveLength(approved ? 1 : 0);
    const decisions =
      (await audits(h.tenantId, 'refund.approved')).length +
      (await audits(h.tenantId, 'refund.rejected')).length;
    expect(decisions).toBe(1);
  });

  it('recordRefund recusa estornar acima do pago líquido (RefundExceedsPaidError)', async () => {
    const h = await hotel('guarda');
    const { reservationId } = await booked(h); // 3000 pagos
    const attempt = (amount: number) =>
      withTenant(h.tenantId, (tx) =>
        recordRefund(tx, {
          tenantId: h.tenantId,
          reservationId,
          userId: h.managerId,
          amount,
          now: new Date(),
        }),
      );
    await expect(attempt(3001)).rejects.toBeInstanceOf(RefundExceedsPaidError);
    await expect(attempt(0)).rejects.toBeInstanceOf(RefundExceedsPaidError);
    await attempt(2000);
    // Líquido agora é 1000: mais 1500 passaria do pago.
    await expect(attempt(1500)).rejects.toBeInstanceOf(RefundExceedsPaidError);
    expect((await state(reservationId)).refunds).toMatchObject([{ amount: 2000 }]);
  });
});
