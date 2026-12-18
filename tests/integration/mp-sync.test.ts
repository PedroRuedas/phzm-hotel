import { randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// Antes do primeiro `getEnv()`: com MP_CLIENT_ID a chave de cifra é obrigatória.
process.env.MP_CLIENT_ID = 'app-teste-123';
process.env.MP_CLIENT_SECRET = 'segredo-do-app';
process.env.PAYMENTS_ENCRYPTION_KEY = randomBytes(32).toString('base64');

import type { LocalDate } from '@/lib/dates';
import {
  createPublicReservation,
  type PublicReservationInput,
} from '@/modules/booking/public-booking';
import { createRoomType } from '@/modules/inventory/inventory';
import { FakeMp } from '@/modules/payments/mp/fake-client';
import { setMpClientForTests } from '@/modules/payments/mp/get-client';
import { cancelOpenPix } from '@/modules/payments/open-pix';
import { syncMpPayment } from '@/modules/payments/sync';
import { cancelReservation } from '@/modules/reservations/change';
import { confirmDeposit } from '@/modules/reservations/deposit';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { db } from '@/server/db/client';
import { sealSecret } from '@/server/security/secrets';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner } from '../setup/factories';

const PASSWORD = 'senha-super-segura';
const NOW = new Date('2034-01-05T15:30:00.000Z');
const CHECK_IN = '2034-02-10' as LocalDate;
const CHECK_OUT = '2034-02-12' as LocalDate;
const MINUTE = 60_000;
let owner: pg.Client;
let mp: FakeMp;

interface Hotel {
  tenantId: string;
  slug: string;
  headers: Headers;
  typeId: string;
  planId: string;
}

/** Hotel do MP (conexão CONNECTED), reserva pelo site, R$ 250/noite, sinal 30%, `rooms` quartos. */
async function hotel(tag: string, rooms = 1): Promise<Hotel> {
  const suffix = `sync-${tag}-${randomUUID().slice(0, 6)}`;
  const slug = `hotel-${suffix}`;
  const reg = await registerHotel({
    acceptTerms: true,
    ownerName: 'Maria Souza',
    email: `${suffix}@example.com`,
    password: PASSWORD,
    hotelName: `Hotel ${suffix}`,
    slug,
  });
  const headers = await signInHeaders(`${suffix}@example.com`, PASSWORD);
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
  await owner.query(
    `insert into tenant_settings (tenant_id, public_booking_enabled, pix_key, pix_key_type,
                                  pix_holder_name, updated_at)
     values ($1, true, 'pix@pousada.com', 'EMAIL', 'Pousada Teste', now())`,
    [reg.tenantId],
  );
  for (let i = 0; i < rooms; i++) {
    await createRoomAsOwner(owner, reg.tenantId, type.id, { name: `Q${i + 1}`, sortOrder: i });
  }
  await owner.query(
    `insert into mp_connection (tenant_id, mp_user_id, nickname, live_mode, access_token_enc,
       refresh_token_enc, expires_at, status, connected_by_user_id, updated_at)
     values ($1, '900100', 'HOTEL_TESTE', false, $2, null, $3, 'CONNECTED', 'u1', now())`,
    [reg.tenantId, sealSecret('AT-SYNC'), new Date(NOW.getTime() + 100 * 24 * 60 * MINUTE)],
  );
  return { tenantId: reg.tenantId, slug, headers, typeId: type.id, planId: rows[0]!.id };
}

function input(h: Hotel): PublicReservationInput {
  return {
    guest: {
      name: 'Joana Lima de Souza',
      phone: '+5511987654321',
      email: 'joana@example.com',
      cpf: '529.982.247-25',
    },
    items: [
      {
        roomTypeId: h.typeId,
        ratePlanId: h.planId,
        checkIn: CHECK_IN,
        checkOut: CHECK_OUT,
        adults: 2,
        children: 0,
      },
    ],
    consent: true,
  } as PublicReservationInput;
}

/** Reserva pelo site, com o Pix do MP já criado: devolve a reserva e o Pix local. */
async function book(h: Hotel) {
  const { token } = await createPublicReservation(h.slug, input(h), `teste-${randomUUID()}`, {
    now: () => NOW,
  });
  const { rows } = await owner.query<{ id: string; deposit_amount: number }>(
    'select id, deposit_amount from reservation where tenant_id = $1 and public_token = $2',
    [h.tenantId, token],
  );
  const reservation = rows[0]!;
  const pix = (await paymentsOf(reservation.id))[0]!;
  expect(pix).toMatchObject({ method: 'PIX_MP', status: 'PENDING' });
  expect(pix.provider_payment_id).toBeTruthy();
  return { reservation, pix, mpId: pix.provider_payment_id! };
}

async function paymentsOf(reservationId: string) {
  const { rows } = await owner.query<{
    id: string;
    kind: string;
    method: string;
    status: string;
    amount: number;
    provider_payment_id: string | null;
    provider_status: string | null;
    orphan: boolean;
    last_synced_at: Date | null;
  }>(
    `select id, kind::text, method::text, status::text, amount, provider_payment_id,
            provider_status, orphan, last_synced_at
       from payment where reservation_id = $1 order by created_at, id`,
    [reservationId],
  );
  return rows;
}

async function reservationStatus(id: string) {
  const { rows } = await owner.query<{ status: string; hold_expires_at: Date | null }>(
    'select status::text, hold_expires_at from reservation where id = $1',
    [id],
  );
  return rows[0]!;
}

async function activeOccupancies(reservationId: string) {
  const { rows } = await owner.query<{ n: number }>(
    `select count(*)::int as n from room_occupancy o join stay s on s.id = o.stay_id
      where s.reservation_id = $1 and o.active`,
    [reservationId],
  );
  return rows[0]!.n;
}

async function audits(tenantId: string, action: string) {
  const { rows } = await owner.query<{ metadata: Record<string, unknown>; entity_id: string }>(
    'select metadata, entity_id from audit_log where tenant_id = $1 and action = $2',
    [tenantId, action],
  );
  return rows;
}

/** O que o job de expiração faz: EXPIRED e ocupações liberadas. */
async function expire(reservationId: string) {
  await owner.query(`update reservation set status = 'EXPIRED' where id = $1`, [reservationId]);
  await owner.query(
    `update room_occupancy set active = false
      where stay_id in (select id from stay where reservation_id = $1)`,
    [reservationId],
  );
}

const deps = () => ({ now: () => NOW, mp });

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

beforeEach(() => {
  mp = new FakeMp();
  setMpClientForTests(mp);
});

afterEach(() => {
  setMpClientForTests(null);
});

afterAll(async () => {
  await owner.end();
  await db.$disconnect();
});

describe('syncMpPayment', () => {
  it('aprovado no MP → CONFIRMED: reserva confirmada com um único DEPOSIT, o próprio Pix, APPROVED', async () => {
    const h = await hotel('confirma');
    const { reservation, pix, mpId } = await book(h);
    mp.approve(mpId);

    expect(await syncMpPayment(h.tenantId, mpId, deps())).toBe('CONFIRMED');

    expect(await reservationStatus(reservation.id)).toMatchObject({
      status: 'CONFIRMED',
      hold_expires_at: null,
    });
    const payments = await paymentsOf(reservation.id);
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({
      id: pix.id,
      kind: 'DEPOSIT',
      method: 'PIX_MP',
      status: 'APPROVED',
      provider_status: 'approved',
      orphan: false,
    });
    expect(payments[0]!.last_synced_at).toEqual(NOW);
    expect(await audits(h.tenantId, 'payment.approved')).toHaveLength(1);
    const confirmed = await audits(h.tenantId, 'reservation.deposit_confirmed');
    expect(confirmed).toHaveLength(1);
    expect(confirmed[0]!.metadata).toMatchObject({ paymentId: pix.id, method: 'PIX_MP' });
    // Status só pelo GET com o token do hotel.
    expect(mp.callsTo('getPayment').map((c) => c.accessToken)).toEqual(['AT-SYNC']);
  });

  it('webhook e consulta ao mesmo tempo: um CONFIRMED, um NOOP e um audit só (Review Focus 1)', async () => {
    const h = await hotel('corrida');
    const { reservation, mpId } = await book(h);
    mp.approve(mpId);

    const outcomes = await Promise.all([
      syncMpPayment(h.tenantId, mpId, deps()),
      syncMpPayment(h.tenantId, mpId, deps()),
    ]);
    expect([...outcomes].sort()).toEqual(['CONFIRMED', 'NOOP']);
    expect(await audits(h.tenantId, 'payment.approved')).toHaveLength(1);
    expect(await audits(h.tenantId, 'reservation.deposit_confirmed')).toHaveLength(1);
    const deposits = (await paymentsOf(reservation.id)).filter((p) => p.kind === 'DEPOSIT');
    expect(deposits).toHaveLength(1);
    expect(deposits[0]!.status).toBe('APPROVED');
  });

  it('aprovado com valor diferente: vira Pix sem quarto com o valor recebido, reserva continua PENDING (T7-a)', async () => {
    const h = await hotel('valor');
    const { reservation, pix, mpId } = await book(h);
    const approved = mp.approve(mpId);
    mp.payments.set(mpId, { ...approved, amountCents: approved.amountCents - 1 });

    expect(await syncMpPayment(h.tenantId, mpId, deps())).toBe('ORPHANED');
    expect((await paymentsOf(reservation.id))[0]).toMatchObject({
      status: 'APPROVED',
      orphan: true,
      amount: pix.amount - 1,
      provider_status: 'approved',
    });
    expect((await reservationStatus(reservation.id)).status).toBe('PENDING');
    expect(await audits(h.tenantId, 'payment.approved')).toHaveLength(0);
    const alert = await audits(h.tenantId, 'payment.amount_mismatch');
    expect(alert).toHaveLength(1);
    expect(alert[0]!.entity_id).toBe(pix.id);
    expect(alert[0]!.metadata).toMatchObject({
      alert: true,
      expected: pix.amount,
      received: pix.amount - 1,
    });
    const orphaned = await audits(h.tenantId, 'payment.orphaned');
    expect(orphaned).toHaveLength(1);
    expect(orphaned[0]!.metadata).toMatchObject({ reason: 'amount_mismatch' });
    // Consultar de novo não repete o alerta nem muda o pagamento.
    expect(await syncMpPayment(h.tenantId, mpId, deps())).toBe('NOOP');
    expect(await audits(h.tenantId, 'payment.amount_mismatch')).toHaveLength(1);
    expect(await audits(h.tenantId, 'payment.orphaned')).toHaveLength(1);
  });

  it('external_reference de outro pagamento: IGNORED, nada aprovado, audit de alerta (Review Focus 2)', async () => {
    const h = await hotel('referencia', 2);
    const { reservation, mpId } = await book(h);
    const other = await book(h);
    const approved = mp.approve(mpId);
    mp.payments.set(mpId, { ...approved, externalReference: other.pix.id });

    expect(await syncMpPayment(h.tenantId, mpId, deps())).toBe('IGNORED');
    expect((await paymentsOf(reservation.id))[0]!.status).toBe('PENDING');
    expect((await paymentsOf(other.reservation.id))[0]!.status).toBe('PENDING');
    expect((await reservationStatus(reservation.id)).status).toBe('PENDING');
    expect((await reservationStatus(other.reservation.id)).status).toBe('PENDING');
    expect(await audits(h.tenantId, 'payment.approved')).toHaveLength(0);
    const alert = await audits(h.tenantId, 'payment.reference_mismatch');
    expect(alert).toHaveLength(1);
    expect(alert[0]!.metadata).toMatchObject({ alert: true });
  });

  it('reserva vencida com o quarto livre → LATE_CONFIRMED e o quarto volta a ser dela', async () => {
    const h = await hotel('tardio');
    const { reservation, pix, mpId } = await book(h);
    await expire(reservation.id);
    mp.approve(mpId);

    expect(await syncMpPayment(h.tenantId, mpId, deps())).toBe('LATE_CONFIRMED');
    expect((await reservationStatus(reservation.id)).status).toBe('CONFIRMED');
    expect(await activeOccupancies(reservation.id)).toBe(1);
    const payments = await paymentsOf(reservation.id);
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({ id: pix.id, status: 'APPROVED', orphan: false });
    expect(await audits(h.tenantId, 'payment.approved')).toHaveLength(1);
  });

  it('reserva vencida de hóspede anonimizado → ORPHANED, não volta a valer', async () => {
    const h = await hotel('anonimizado');
    const { reservation, pix, mpId } = await book(h);
    await expire(reservation.id);
    await owner.query(
      `update guest set name = 'Hóspede anonimizado', anonymized_at = now()
        where id = (select guest_id from reservation where id = $1)`,
      [reservation.id],
    );
    mp.approve(mpId);

    expect(await syncMpPayment(h.tenantId, mpId, deps())).toBe('ORPHANED');
    expect((await reservationStatus(reservation.id)).status).toBe('EXPIRED');
    expect(await activeOccupancies(reservation.id)).toBe(0);
    expect((await paymentsOf(reservation.id))[0]).toMatchObject({
      id: pix.id,
      status: 'APPROVED',
      orphan: true,
    });
    const alert = await audits(h.tenantId, 'payment.orphaned');
    expect(alert).toHaveLength(1);
    expect(alert[0]!.metadata).toMatchObject({ alert: true, reason: 'guest_anonymized' });
    expect(mp.callsTo('refund')).toHaveLength(0);
  });

  it('reserva vencida com o quarto tomado → ORPHANED e a outra reserva fica intacta', async () => {
    const h = await hotel('tomado');
    const { reservation, pix, mpId } = await book(h);
    await expire(reservation.id);
    const other = await book(h);
    mp.approve(mpId);

    expect(await syncMpPayment(h.tenantId, mpId, deps())).toBe('ORPHANED');
    expect((await reservationStatus(reservation.id)).status).toBe('EXPIRED');
    expect(await activeOccupancies(reservation.id)).toBe(0);
    expect((await paymentsOf(reservation.id))[0]).toMatchObject({
      id: pix.id,
      status: 'APPROVED',
      orphan: true,
    });
    expect((await reservationStatus(other.reservation.id)).status).toBe('PENDING');
    expect(await activeOccupancies(other.reservation.id)).toBe(1);
    expect((await paymentsOf(other.reservation.id))[0]!.status).toBe('PENDING');
    const alert = await audits(h.tenantId, 'payment.orphaned');
    expect(alert).toHaveLength(1);
    expect(alert[0]!.metadata).toMatchObject({ alert: true, reason: 'room_taken' });
    expect(mp.callsTo('refund')).toHaveLength(0);
  });

  it('reserva cancelada + aprovação → ORPHANED, sem estorno automático', async () => {
    const h = await hotel('cancelada');
    const { reservation, pix, mpId } = await book(h);
    await cancelReservation(
      h.headers,
      h.slug,
      { reservationId: reservation.id },
      { now: () => NOW },
    );
    // O hóspede pagou o QR antes do cancelamento chegar ao MP.
    mp.approve(mpId);

    expect(await syncMpPayment(h.tenantId, mpId, deps())).toBe('ORPHANED');
    expect((await reservationStatus(reservation.id)).status).toBe('CANCELLED');
    expect((await paymentsOf(reservation.id))[0]).toMatchObject({
      id: pix.id,
      status: 'APPROVED',
      orphan: true,
    });
    expect(await audits(h.tenantId, 'payment.orphaned')).toHaveLength(1);
    expect(mp.callsTo('refund')).toHaveLength(0);
    // De novo: nada muda.
    expect(await syncMpPayment(h.tenantId, mpId, deps())).toBe('NOOP');
    expect(await audits(h.tenantId, 'payment.orphaned')).toHaveLength(1);
  });

  it('rejected → REJECTED localmente; cancelled → EXPIRED', async () => {
    const h = await hotel('recusa', 2);
    const a = await book(h);
    const b = await book(h);
    mp.reject(a.mpId);
    mp.expire(b.mpId);

    expect(await syncMpPayment(h.tenantId, a.mpId, deps())).toBe('REJECTED');
    expect((await paymentsOf(a.reservation.id))[0]!.status).toBe('REJECTED');
    expect(await syncMpPayment(h.tenantId, b.mpId, deps())).toBe('REJECTED');
    expect((await paymentsOf(b.reservation.id))[0]!.status).toBe('EXPIRED');
    expect((await reservationStatus(a.reservation.id)).status).toBe('PENDING');
    // Já terminal e igual ao alvo.
    expect(await syncMpPayment(h.tenantId, a.mpId, deps())).toBe('NOOP');
  });

  it('pending → NOOP, só anota a consulta', async () => {
    const h = await hotel('pendente');
    const { reservation, mpId } = await book(h);
    expect(await syncMpPayment(h.tenantId, mpId, deps())).toBe('NOOP');
    expect((await paymentsOf(reservation.id))[0]).toMatchObject({
      status: 'PENDING',
      provider_status: 'pending',
      last_synced_at: NOW,
    });
  });

  it('refunded no MP depois de aprovado: grava o status bruto e audita alerta, NOOP', async () => {
    const h = await hotel('estornado');
    const { reservation, mpId } = await book(h);
    mp.approve(mpId);
    expect(await syncMpPayment(h.tenantId, mpId, deps())).toBe('CONFIRMED');
    const approved = mp.payments.get(mpId)!;
    mp.payments.set(mpId, { ...approved, status: 'charged_back' });

    expect(await syncMpPayment(h.tenantId, mpId, deps())).toBe('NOOP');
    expect((await paymentsOf(reservation.id))[0]).toMatchObject({
      status: 'APPROVED',
      provider_status: 'charged_back',
    });
    const alert = await audits(h.tenantId, 'payment.provider_reversed');
    expect(alert).toHaveLength(1);
    expect(alert[0]!.metadata).toMatchObject({ alert: true, providerStatus: 'charged_back' });
  });

  it('sem conexão, ou id desconhecido neste hotel: IGNORED sem consultar o MP', async () => {
    const h = await hotel('sem-acesso');
    const { mpId } = await book(h);
    mp.approve(mpId);
    expect(await syncMpPayment(h.tenantId, '999999999', deps())).toBe('IGNORED');
    await owner.query(`update mp_connection set status = 'DISCONNECTED' where tenant_id = $1`, [
      h.tenantId,
    ]);
    expect(await syncMpPayment(h.tenantId, mpId, deps())).toBe('IGNORED');
    expect(mp.callsTo('getPayment')).toHaveLength(0);
  });

  it('id de pagamento de outro hotel: IGNORED e nada muda em nenhum dos dois', async () => {
    const a = await hotel('hotel-a');
    const b = await hotel('hotel-b');
    const { reservation, mpId } = await book(b);
    mp.approve(mpId);
    expect(await syncMpPayment(a.tenantId, mpId, deps())).toBe('IGNORED');
    expect((await paymentsOf(reservation.id))[0]!.status).toBe('PENDING');
    expect((await reservationStatus(reservation.id)).status).toBe('PENDING');
  });
});

describe('confirmação manual e cancelamento encerram o Pix do MP aberto', () => {
  it('confirmar o sinal à mão cancela o Pix no MP e o pagamento local vira EXPIRED', async () => {
    const h = await hotel('manual');
    const { reservation, pix, mpId } = await book(h);

    await confirmDeposit(
      h.headers,
      h.slug,
      { reservationId: reservation.id, method: 'CASH' },
      { now: () => NOW },
    );

    expect((await reservationStatus(reservation.id)).status).toBe('CONFIRMED');
    expect(mp.callsTo('cancelPayment').map((c) => c.args[0])).toEqual([mpId]);
    expect(mp.payments.get(mpId)?.status).toBe('cancelled');
    const payments = await paymentsOf(reservation.id);
    expect(payments.find((p) => p.id === pix.id)?.status).toBe('EXPIRED');
    // O manual grava o seu próprio DEPOSIT (CASH).
    expect(payments.filter((p) => p.status === 'APPROVED').map((p) => p.method)).toEqual(['CASH']);
  });

  it('cancelar a reserva cancela o Pix no MP e o pagamento local vira EXPIRED', async () => {
    const h = await hotel('cancela');
    const { reservation, pix, mpId } = await book(h);

    await cancelReservation(
      h.headers,
      h.slug,
      { reservationId: reservation.id },
      { now: () => NOW },
    );

    expect((await reservationStatus(reservation.id)).status).toBe('CANCELLED');
    expect(mp.callsTo('cancelPayment').map((c) => c.args[0])).toEqual([mpId]);
    expect(mp.payments.get(mpId)?.status).toBe('cancelled');
    expect((await paymentsOf(reservation.id)).find((p) => p.id === pix.id)?.status).toBe('EXPIRED');
  });

  it('PIX_MP PENDING sem id do MP (criação interrompida) vira EXPIRED sem chamar o MP', async () => {
    const h = await hotel('sem-id');
    const { reservation, pix } = await book(h);
    await owner.query(
      `update payment set provider_payment_id = null, qr_code = null, qr_code_base64 = null
        where id = $1`,
      [pix.id],
    );

    const result = await cancelOpenPix(
      h.tenantId,
      { reservationId: reservation.id, reason: 'test', actorUserId: null },
      { mp },
    );
    expect(result).toEqual({ expired: 1, kept: 0 });
    expect((await paymentsOf(reservation.id))[0]!.status).toBe('EXPIRED');
    expect(mp.callsTo('cancelPayment')).toHaveLength(0);
    expect(mp.callsTo('getPayment')).toHaveLength(0);
  });
});
