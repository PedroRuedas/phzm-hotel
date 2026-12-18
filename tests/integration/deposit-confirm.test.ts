import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createRoomType } from '@/modules/inventory/inventory';
import { reservationBalance } from '@/modules/reservations/balance';
import { cancelReservation } from '@/modules/reservations/change';
import {
  LateDepositGuestAnonymizedError,
  LateDepositPastCheckInError,
  LateDepositRoomTakenError,
  confirmDeposit,
} from '@/modules/reservations/deposit';
import { createDeskReservation } from '@/modules/reservations/desk';
import { getReservationFolio, searchReservations } from '@/modules/reservations/folio';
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
  userId: string;
  slug: string;
  headers: Headers;
  roomTypeId: string;
  ratePlanId: string;
}

// Slugs `hotel-dep-*` com sufixo aleatório: o banco de teste é compartilhado.
async function hotel(tag: string): Promise<Hotel> {
  const suffix = `dep-${tag}-${randomUUID().slice(0, 6)}`;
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

const NOW = new Date('2034-01-05T15:30:00.000Z');

/** Reserva de 2 noites a 25000 por quarto (total 50000 por quarto), aguardando o sinal. */
async function pending(h: Hotel, roomIds: string[]) {
  return createDeskReservation(
    h.headers,
    h.slug,
    {
      guest: { name: 'João da Silva' },
      stays: roomIds.map((roomId) => ({
        roomId,
        ratePlanId: h.ratePlanId,
        checkIn: '2034-02-10',
        checkOut: '2034-02-12',
        adults: 2,
      })),
      awaitDeposit: true,
    },
    { now: () => NOW },
  );
}

async function room(h: Hotel): Promise<string> {
  return (await createRoomAsOwner(owner, h.tenantId, h.roomTypeId)).id;
}

/** O que o job de expiração (Task 4) fará: EXPIRED e ocupações liberadas. */
async function expire(reservationId: string) {
  await owner.query(`update reservation set status = 'EXPIRED' where id = $1`, [reservationId]);
  await owner.query(
    `update room_occupancy set active = false
      where stay_id in (select id from stay where reservation_id = $1)`,
    [reservationId],
  );
}

async function snapshot(reservationId: string) {
  const r = await owner.query<{ status: string; hold_expires_at: Date | null }>(
    'select status::text as status, hold_expires_at from reservation where id = $1',
    [reservationId],
  );
  const occ = await owner.query<{ active: boolean }>(
    `select o.active from room_occupancy o join stay s on s.id = o.stay_id
      where s.reservation_id = $1 order by s.id`,
    [reservationId],
  );
  const pay = await owner.query<{
    kind: string;
    method: string;
    amount: number;
    status: string;
    confirmed_by_user_id: string | null;
  }>(
    `select kind::text as kind, method::text as method, amount, status::text as status,
            confirmed_by_user_id
       from payment where reservation_id = $1`,
    [reservationId],
  );
  return {
    status: r.rows[0]!.status,
    holdExpiresAt: r.rows[0]!.hold_expires_at,
    occupancies: occ.rows.map((o) => o.active),
    payments: pay.rows,
  };
}

async function audits(tenantId: string, action: string) {
  const { rows } = await owner.query<{ metadata: Record<string, unknown> }>(
    'select metadata from audit_log where tenant_id = $1 and action = $2',
    [tenantId, action],
  );
  return rows.map((r) => r.metadata);
}

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  await owner.end();
  await db.$disconnect();
});

describe('reserva de balcão aguardando sinal', () => {
  it('nasce PENDING, com prazo de deskHoldHours a partir de now e sinal de 30%', async () => {
    const h = await hotel('pend');
    const { reservationId } = await pending(h, [await room(h)]);
    const { rows } = await owner.query<{
      status: string;
      hold_expires_at: Date;
      deposit_amount: number;
      total: number;
    }>(
      'select status::text as status, hold_expires_at, deposit_amount, total from reservation where id = $1',
      [reservationId],
    );
    expect(rows[0]).toMatchObject({ status: 'PENDING', total: 50000, deposit_amount: 15000 });
    expect(rows[0]!.hold_expires_at.toISOString()).toBe('2034-01-06T15:30:00.000Z');
    // O quarto fica segurado enquanto espera.
    expect((await snapshot(reservationId)).occupancies).toEqual([true]);
    const [created] = await audits(h.tenantId, 'reservation.created');
    expect(created).toMatchObject({ awaitDeposit: true, depositAmount: 15000 });
  });

  it('usa o deskHoldHours do hotel', async () => {
    const h = await hotel('horas');
    await owner.query(
      `insert into tenant_settings (tenant_id, desk_hold_hours, updated_at) values ($1, 6, now())`,
      [h.tenantId],
    );
    const { reservationId } = await pending(h, [await room(h)]);
    expect((await snapshot(reservationId)).holdExpiresAt!.toISOString()).toBe(
      '2034-01-05T21:30:00.000Z',
    );
  });

  it('sem awaitDeposit continua CONFIRMED, sem prazo, e grava o sinal', async () => {
    const h = await hotel('conf');
    const { reservationId } = await createDeskReservation(h.headers, h.slug, {
      guest: { name: 'Ana' },
      stays: [
        {
          roomId: await room(h),
          ratePlanId: h.ratePlanId,
          checkIn: '2034-03-01',
          checkOut: '2034-03-03',
          adults: 1,
        },
      ],
    });
    const { rows } = await owner.query(
      'select status::text as status, hold_expires_at, deposit_amount from reservation where id = $1',
      [reservationId],
    );
    expect(rows[0]).toEqual({ status: 'CONFIRMED', hold_expires_at: null, deposit_amount: 15000 });
    const [created] = await audits(h.tenantId, 'reservation.created');
    expect(created).toMatchObject({ awaitDeposit: false });
  });
});

describe('confirmDeposit', () => {
  it('PENDING vira CONFIRMED, com o pagamento do sinal e o saldo certo', async () => {
    const h = await hotel('ok');
    const { reservationId } = await pending(h, [await room(h)]);
    const result = await confirmDeposit(h.headers, h.slug, {
      reservationId,
      method: 'PIX_MANUAL',
    });
    expect(result).toEqual({ reactivated: false });
    const after = await snapshot(reservationId);
    expect(after.status).toBe('CONFIRMED');
    expect(after.holdExpiresAt).toBeNull();
    expect(after.occupancies).toEqual([true]);
    expect(after.payments).toEqual([
      {
        kind: 'DEPOSIT',
        method: 'PIX_MANUAL',
        amount: 15000,
        status: 'APPROVED',
        confirmed_by_user_id: h.userId,
      },
    ]);
    const balance = await withTenant(h.tenantId, (tx) =>
      reservationBalance(tx, h.tenantId, reservationId),
    );
    expect(balance).toEqual({ total: 50000, extras: 0, paid: 15000, balance: 35000 });
    const [audit] = await audits(h.tenantId, 'reservation.deposit_confirmed');
    expect(audit).toMatchObject({ reactivated: false, amount: 15000, method: 'PIX_MANUAL' });
  });

  it('aceita outro valor e outra forma de pagamento', async () => {
    const h = await hotel('valor');
    const { reservationId } = await pending(h, [await room(h)]);
    await confirmDeposit(h.headers, h.slug, { reservationId, method: 'CASH', amount: 20000 });
    expect((await snapshot(reservationId)).payments).toMatchObject([
      { method: 'CASH', amount: 20000, kind: 'DEPOSIT' },
    ]);
  });

  it('EXPIRED com o quarto livre: reocupa e reativa', async () => {
    const h = await hotel('reativa');
    const { reservationId } = await pending(h, [await room(h), await room(h)]);
    await expire(reservationId);
    expect((await snapshot(reservationId)).occupancies).toEqual([false, false]);

    const result = await confirmDeposit(h.headers, h.slug, {
      reservationId,
      method: 'PIX_MANUAL',
    });
    expect(result).toEqual({ reactivated: true });
    const after = await snapshot(reservationId);
    expect(after.status).toBe('CONFIRMED');
    expect(after.holdExpiresAt).toBeNull();
    expect(after.occupancies).toEqual([true, true]);
    expect(after.payments).toHaveLength(1);
    expect(after.payments[0]).toMatchObject({ amount: 30000, status: 'APPROVED' });
    const [audit] = await audits(h.tenantId, 'reservation.deposit_confirmed');
    expect(audit).toMatchObject({ reactivated: true });
  });

  it('EXPIRED com um dos quartos já tomado: LateDepositRoomTakenError e nada muda', async () => {
    const h = await hotel('tomado');
    const free = await room(h);
    const taken = await room(h);
    const { reservationId } = await pending(h, [free, taken]);
    await expire(reservationId);
    // Outro hóspede pega um dos quartos, numa noite só.
    await createDeskReservation(h.headers, h.slug, {
      guest: { name: 'Outra pessoa' },
      stays: [
        {
          roomId: taken,
          ratePlanId: h.ratePlanId,
          checkIn: '2034-02-11',
          checkOut: '2034-02-12',
          adults: 1,
        },
      ],
    });
    const before = await snapshot(reservationId);

    const attempt = confirmDeposit(h.headers, h.slug, { reservationId, method: 'PIX_MANUAL' });
    await expect(attempt).rejects.toBeInstanceOf(LateDepositRoomTakenError);
    await expect(attempt).rejects.toThrow(
      'O quarto já foi ocupado por outra reserva. Devolva o Pix ao hóspede ou faça uma nova reserva.',
    );
    const after = await snapshot(reservationId);
    expect(after).toEqual(before);
    expect(after.status).toBe('EXPIRED');
    expect(after.occupancies).toEqual([false, false]);
    expect(after.payments).toEqual([]);
    expect(await audits(h.tenantId, 'reservation.deposit_confirmed')).toEqual([]);
  });

  it('EXPIRED com uma ocupação ainda ativa: reativa só as outras, sem P2002', async () => {
    const h = await hotel('avulsa');
    const { reservationId } = await pending(h, [await room(h), await room(h)]);
    await expire(reservationId);
    // Linha avulsa: uma das ocupações ficou ativa (ex.: correção manual).
    await owner.query(
      `update room_occupancy set active = true
        where stay_id = (select id from stay where reservation_id = $1 order by id limit 1)`,
      [reservationId],
    );
    const result = await confirmDeposit(h.headers, h.slug, {
      reservationId,
      method: 'PIX_MANUAL',
    });
    expect(result).toEqual({ reactivated: true });
    const after = await snapshot(reservationId);
    expect(after.status).toBe('CONFIRMED');
    expect(after.occupancies).toEqual([true, true]);
  });

  it('EXPIRED de hóspede anonimizado: não volta, LateDepositGuestAnonymizedError e nada muda', async () => {
    const h = await hotel('anonimizado');
    const { reservationId } = await pending(h, [await room(h)]);
    await expire(reservationId);
    await owner.query(
      `update guest set name = 'Hóspede anonimizado', anonymized_at = now()
        where id = (select guest_id from reservation where id = $1)`,
      [reservationId],
    );
    const before = await snapshot(reservationId);

    const attempt = confirmDeposit(h.headers, h.slug, { reservationId, method: 'PIX_MANUAL' });
    await expect(attempt).rejects.toBeInstanceOf(LateDepositGuestAnonymizedError);
    await expect(attempt).rejects.toThrow(/Devolva o Pix ao hóspede/);
    const after = await snapshot(reservationId);
    expect(after).toEqual(before);
    expect(after.status).toBe('EXPIRED');
    expect(after.occupancies).toEqual([false]);
    expect(await audits(h.tenantId, 'reservation.deposit_confirmed')).toEqual([]);
  });

  it('EXPIRED com a entrada já passada: LateDepositPastCheckInError e nada muda', async () => {
    const h = await hotel('passou');
    const { reservationId } = await pending(h, [await room(h)]);
    await expire(reservationId);
    const before = await snapshot(reservationId);
    // 2034-02-11 08:00 em São Paulo: a entrada (10/02) foi ontem no fuso do hotel.
    const late = confirmDeposit(
      h.headers,
      h.slug,
      { reservationId, method: 'PIX_MANUAL' },
      { now: () => new Date('2034-02-11T11:00:00.000Z') },
    );
    await expect(late).rejects.toBeInstanceOf(LateDepositPastCheckInError);
    await expect(late).rejects.toThrow(
      'A data de entrada já passou. Devolva o Pix ao hóspede ou faça uma nova reserva.',
    );
    expect(await snapshot(reservationId)).toEqual(before);

    // No próprio dia da entrada (fuso do hotel: 10/02 às 23:30) ainda reativa.
    const sameDay = await confirmDeposit(
      h.headers,
      h.slug,
      { reservationId, method: 'PIX_MANUAL' },
      { now: () => new Date('2034-02-11T02:30:00.000Z') },
    );
    expect(sameDay).toEqual({ reactivated: true });
  });

  it('PENDING com a entrada já passada ainda confirma (o hóspede pode chegar atrasado)', async () => {
    const h = await hotel('pend-passou');
    const { reservationId } = await pending(h, [await room(h)]);
    const result = await confirmDeposit(
      h.headers,
      h.slug,
      { reservationId, method: 'PIX_MANUAL' },
      { now: () => new Date('2034-02-11T11:00:00.000Z') },
    );
    expect(result).toEqual({ reactivated: false });
  });

  it('EXPIRED com o quarto desativado: mesma orientação do quarto tomado', async () => {
    const h = await hotel('desativado');
    const roomId = await room(h);
    const { reservationId } = await pending(h, [roomId]);
    await expire(reservationId);
    await owner.query('update room set active = false where id = $1', [roomId]);
    const before = await snapshot(reservationId);
    const attempt = confirmDeposit(h.headers, h.slug, { reservationId, method: 'PIX_MANUAL' });
    await expect(attempt).rejects.toBeInstanceOf(LateDepositRoomTakenError);
    await expect(attempt).rejects.toThrow(
      'O quarto foi desativado. Devolva o Pix ao hóspede ou faça uma nova reserva.',
    );
    expect(await snapshot(reservationId)).toEqual(before);
  });

  it('CANCELLED e CONFIRMED: InvalidTransitionError, sem pagamento', async () => {
    const h = await hotel('cancel');
    const { reservationId } = await pending(h, [await room(h)]);
    await cancelReservation(h.headers, h.slug, { reservationId });
    await expect(
      confirmDeposit(h.headers, h.slug, { reservationId, method: 'PIX_MANUAL' }),
    ).rejects.toBeInstanceOf(InvalidTransitionError);

    const other = await pending(h, [await room(h)]);
    await confirmDeposit(h.headers, h.slug, {
      reservationId: other.reservationId,
      method: 'PIX_MANUAL',
    });
    await expect(
      confirmDeposit(h.headers, h.slug, { reservationId: other.reservationId, method: 'CASH' }),
    ).rejects.toBeInstanceOf(InvalidTransitionError);
    expect((await snapshot(reservationId)).payments).toEqual([]);
    expect((await snapshot(other.reservationId)).payments).toHaveLength(1);
  });

  it('ficha e lista: sinal, prazo e o filtro "aguardando sinal"', async () => {
    const h = await hotel('lista');
    const waiting = await pending(h, [await room(h)]);
    const done = await pending(h, [await room(h)]);
    await confirmDeposit(h.headers, h.slug, {
      reservationId: done.reservationId,
      method: 'PIX_MANUAL',
    });
    const folio = await getReservationFolio(h.headers, h.slug, waiting.code);
    expect(folio).toMatchObject({
      status: 'PENDING',
      depositAmount: 15000,
      holdExpiresAt: new Date('2034-01-06T15:30:00.000Z'),
      canConfirmDeposit: true,
      // Na PENDING o dinheiro só entra pelo sinal: "Registrar pagamento" fica escondido.
      canPay: false,
    });
    expect(await getReservationFolio(h.headers, h.slug, done.code)).toMatchObject({
      canConfirmDeposit: false,
      canPay: true,
    });
    const list = await searchReservations(h.headers, h.slug, { awaitingDeposit: true });
    expect(list.items.map((r) => r.code)).toEqual([waiting.code]);
    const all = await searchReservations(h.headers, h.slug, {});
    expect(all.items).toHaveLength(2);
  });

  it('a Limpeza recebe ForbiddenError', async () => {
    const h = await hotel('limpeza');
    const { reservationId } = await pending(h, [await room(h)]);
    const email = `dep-hk-${randomUUID().slice(0, 6)}@example.com`;
    const res = await getAuth().api.signUpEmail({
      body: { name: 'Camareira', email, password: PASSWORD },
    });
    await owner.query(
      `insert into member (id, organization_id, user_id, role, created_at)
       values (gen_random_uuid(), $1, $2, 'housekeeping', now())`,
      [h.tenantId, res.user.id],
    );
    const hk = await signInHeaders(email, PASSWORD);
    await expect(
      confirmDeposit(hk, h.slug, { reservationId, method: 'PIX_MANUAL' }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect((await snapshot(reservationId)).status).toBe('PENDING');
  });
});
