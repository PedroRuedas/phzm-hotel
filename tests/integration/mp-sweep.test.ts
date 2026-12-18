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
import { getPublicReservationView } from '@/modules/booking/public-reservation-view';
import { createRoomType } from '@/modules/inventory/inventory';
import { FakeMp } from '@/modules/payments/mp/fake-client';
import { setMpClientForTests } from '@/modules/payments/mp/get-client';
import { cancelOpenPix } from '@/modules/payments/open-pix';
import { ensurePixForReservation } from '@/modules/payments/pix';
import { sweepPayments } from '@/modules/payments/sweep';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { db } from '@/server/db/client';
import type { OwnerQuery } from '@/server/db/owner';
import { sealSecret } from '@/server/security/secrets';
import { QUEUES } from '@/worker/boss';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner } from '../setup/factories';

const PASSWORD = 'senha-super-segura';
const NOW = new Date('2034-01-05T15:30:00.000Z');
const CHECK_IN = '2034-02-10' as LocalDate;
const CHECK_OUT = '2034-02-12' as LocalDate;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
let owner: pg.Client;
let mp: FakeMp;

interface Hotel {
  tenantId: string;
  slug: string;
  typeId: string;
  planId: string;
}

async function hotel(tag: string): Promise<Hotel> {
  const suffix = `sweep-${tag}-${randomUUID().slice(0, 6)}`;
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
  await createRoomAsOwner(owner, reg.tenantId, type.id, { name: 'Q1' });
  await owner.query(
    `insert into mp_connection (tenant_id, mp_user_id, nickname, live_mode, access_token_enc,
       refresh_token_enc, expires_at, status, connected_by_user_id, updated_at)
     values ($1, '900100', 'HOTEL_TESTE', false, $2, null, $3, 'CONNECTED', 'u1', now())`,
    [reg.tenantId, sealSecret('AT-SWEEP'), new Date(NOW.getTime() + 100 * 24 * HOUR)],
  );
  return { tenantId: reg.tenantId, slug, typeId: type.id, planId: rows[0]!.id };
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

async function book(h: Hotel) {
  const { token } = await createPublicReservation(h.slug, input(h), `teste-${randomUUID()}`, {
    now: () => NOW,
  });
  const { rows } = await owner.query<{ id: string }>(
    'select id from reservation where tenant_id = $1 and public_token = $2',
    [h.tenantId, token],
  );
  const reservationId = rows[0]!.id;
  const pix = (await paymentsOf(reservationId))[0]!;
  return { token, reservationId, pix, mpId: pix.provider_payment_id! };
}

async function paymentsOf(reservationId: string) {
  const { rows } = await owner.query<{
    id: string;
    status: string;
    provider_payment_id: string | null;
    provider_status: string | null;
    expires_at: Date | null;
  }>(
    `select id, status::text, provider_payment_id, provider_status, expires_at
       from payment where reservation_id = $1 order by created_at, id`,
    [reservationId],
  );
  return rows;
}

async function reservationStatus(id: string): Promise<string> {
  const { rows } = await owner.query<{ status: string }>(
    'select status::text from reservation where id = $1',
    [id],
  );
  return rows[0]!.status;
}

async function addEvent(tenantId: string, dataId: string, attempts = 0): Promise<string> {
  const { rows } = await owner.query<{ id: string }>(
    `insert into webhook_event (id, tenant_id, request_id, data_id, topic, attempts)
     values (gen_random_uuid(), $1, $2, $3, 'payment', $4) returning id`,
    [tenantId, randomUUID(), dataId, attempts],
  );
  return rows[0]!.id;
}

async function event(id: string) {
  const { rows } = await owner.query<{
    processed_at: Date | null;
    attempts: number;
    last_error: string | null;
  }>('select processed_at, attempts, last_error from webhook_event where id = $1', [id]);
  return rows[0]!;
}

/** Descoberta restrita aos hotéis do teste (os outros arquivos rodam no mesmo banco). */
function only(...tenantIds: string[]): OwnerQuery {
  return {
    async query<R extends Record<string, unknown>>() {
      return { rows: tenantIds.map((id) => ({ id })) as unknown as R[] };
    },
  };
}

const deps = (now = NOW) => ({ now: () => now, mp });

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

describe('sweepPayments (worker, a cada minuto)', () => {
  it('fila do worker registrada', () => {
    expect(QUEUES.paymentsSweep).toBe('payments.sweep');
  });

  it('evento não processado é processado: reserva CONFIRMED, evento com processed_at', async () => {
    const h = await hotel('evt');
    const { reservationId, mpId } = await book(h);
    mp.approve(mpId);
    const eventId = await addEvent(h.tenantId, mpId);

    const result = await sweepPayments(only(h.tenantId), deps());
    expect(result).toMatchObject({ events: 1, failed: 0 });

    expect(await reservationStatus(reservationId)).toBe('CONFIRMED');
    const row = await event(eventId);
    expect(row.processed_at).not.toBeNull();
    expect(row.attempts).toBe(1);
    // Evento e Pix PENDING do mesmo id: uma consulta só.
    expect(mp.callsTo('getPayment')).toHaveLength(1);
  });

  it('evento com 10 tentativas não é mais tentado', async () => {
    const h = await hotel('evt10');
    const { mpId } = await book(h);
    // Pix já fechado no MP: só o evento poderia consultar.
    await owner.query(
      `update payment set provider_status = 'cancelled', status = 'EXPIRED'
                        where provider_payment_id = $1`,
      [mpId],
    );
    const eventId = await addEvent(h.tenantId, mpId, 10);

    await sweepPayments(only(h.tenantId), deps());
    expect(mp.callsTo('getPayment')).toHaveLength(0);
    expect(await event(eventId)).toMatchObject({ processed_at: null, attempts: 10 });
  });

  it('Pix PENDING aprovado no MP sem webhook: a varredura confirma', async () => {
    const h = await hotel('pend');
    const { reservationId, mpId } = await book(h);
    mp.approve(mpId);

    const result = await sweepPayments(only(h.tenantId), deps());
    expect(result.pix).toBe(1);
    expect(await reservationStatus(reservationId)).toBe('CONFIRMED');
  });

  it('Pix PENDING vencido há mais de 24 h não é consultado', async () => {
    const h = await hotel('old');
    const { pix } = await book(h);
    const later = new Date(pix.expires_at!.getTime() + 25 * HOUR);

    await sweepPayments(only(h.tenantId), deps(later));
    expect(mp.callsTo('getPayment')).toHaveLength(0);
  });

  it('Pix EXPIRED localmente (MP fora do ar ao encerrar) e pago depois no MP → APPROVED (T6-1)', async () => {
    const h = await hotel('t61');
    const { reservationId, mpId } = await book(h);
    // Encerrado sem falar com o MP: o status do MP ficou desconhecido.
    await cancelOpenPix(h.tenantId, {
      reservationId,
      accessToken: null,
      reason: 'teste',
      actorUserId: null,
    });
    expect((await paymentsOf(reservationId))[0]!.status).toBe('EXPIRED');
    mp.approve(mpId);

    await sweepPayments(only(h.tenantId), deps());
    expect((await paymentsOf(reservationId))[0]).toMatchObject({
      status: 'APPROVED',
      provider_status: 'approved',
    });
  });

  it('Pix EXPIRED cujo status no MP já é final (cancelled) não é consultado de novo', async () => {
    const h = await hotel('final');
    const { mpId } = await book(h);
    await owner.query(
      `update payment set provider_status = 'cancelled', status = 'EXPIRED'
                        where provider_payment_id = $1`,
      [mpId],
    );

    await sweepPayments(only(h.tenantId), deps());
    expect(mp.callsTo('getPayment')).toHaveLength(0);
  });

  it('PENDING com status do MP approved (valor divergente) não é consultado a cada minuto (T6-2)', async () => {
    const h = await hotel('t62');
    const { mpId } = await book(h);
    await owner.query(
      `update payment set provider_status = 'approved' where provider_payment_id = $1`,
      [mpId],
    );

    await sweepPayments(only(h.tenantId), deps());
    expect(mp.callsTo('getPayment')).toHaveLength(0);
  });

  it('um hotel com falha não para os outros; um item com falha anota o erro e segue', async () => {
    const a = await hotel('falha-a');
    const b = await hotel('falha-b');
    const ra = await book(a);
    const rb = await book(b);
    mp.approve(ra.mpId);
    mp.approve(rb.mpId);
    const eventA = await addEvent(a.tenantId, ra.mpId);
    // O primeiro GET (o do evento de A) falha.
    mp.failNext('UNAVAILABLE');

    const result = await sweepPayments(only('nao-e-uuid', a.tenantId, b.tenantId), deps());
    expect(result.failed).toBeGreaterThanOrEqual(2);
    expect(await event(eventA)).toMatchObject({
      processed_at: null,
      attempts: 1,
      last_error: 'UNAVAILABLE',
    });
    expect(await reservationStatus(rb.reservationId)).toBe('CONFIRMED');
  });

  it('REFUND PENDING: chama o gancho de estorno por hotel (Task 7)', async () => {
    const h = await hotel('refund');
    const seen: string[] = [];
    const result = await sweepPayments(only(h.tenantId), {
      ...deps(),
      processRefunds: async (tenantId: string) => {
        seen.push(tenantId);
        return 0;
      },
    });
    expect(seen).toEqual([h.tenantId]);
    expect(result.refunds).toBe(0);
  });
});

describe('Pix pago com valor divergente (PENDING + provider_status approved) — T6-2', () => {
  it('o QR não é reaproveitado nem um Pix novo é criado; a tela não mostra QR nem chave', async () => {
    const h = await hotel('t62qr');
    const { token, reservationId, mpId } = await book(h);
    await owner.query(
      `update payment set provider_status = 'approved' where provider_payment_id = $1`,
      [mpId],
    );

    const created = mp.callsTo('createPix').length;

    const result = await ensurePixForReservation(h.tenantId, reservationId, undefined, deps());
    expect(result).toEqual({ ok: false, reason: 'NOT_PAYABLE' });
    expect(mp.callsTo('createPix')).toHaveLength(created);
    expect(await paymentsOf(reservationId)).toHaveLength(1);

    const view = await getPublicReservationView(h.slug, token);
    expect(view).toMatchObject({ pixState: 'IN_REVIEW', mpPix: null, pix: null });
  });
});
