import { createHmac, randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

let requestHeaders = new Headers();
vi.mock('next/headers', () => ({ headers: async () => requestHeaders }));

// Antes do primeiro `getEnv()`: com MP_CLIENT_ID a chave de cifra é obrigatória.
process.env.MP_CLIENT_ID = 'app-teste-123';
process.env.MP_CLIENT_SECRET = 'segredo-do-app';
process.env.MP_WEBHOOK_SECRET = 'segredo-do-webhook';
process.env.PAYMENTS_ENCRYPTION_KEY = randomBytes(32).toString('base64');

import { GET as statusRoute } from '@/app/(public-booking)/reservar/[tenantSlug]/r/[token]/status/route';
import { POST as webhookRoute } from '@/app/api/webhooks/mercadopago/[tenantId]/route';
import type { LocalDate } from '@/lib/dates';
import {
  createPublicReservation,
  type PublicReservationInput,
} from '@/modules/booking/public-booking';
import { createRoomType } from '@/modules/inventory/inventory';
import { FakeMp } from '@/modules/payments/mp/fake-client';
import { setMpClientForTests } from '@/modules/payments/mp/get-client';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { db } from '@/server/db/client';
import { sealSecret } from '@/server/security/secrets';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner } from '../setup/factories';

const PASSWORD = 'senha-super-segura';
const SECRET = 'segredo-do-webhook';
// O webhook e a rota de status usam o relógio real; a reserva fica no futuro distante.
const NOW = new Date('2034-01-05T15:30:00.000Z');
const CHECK_IN = '2034-02-10' as LocalDate;
const CHECK_OUT = '2034-02-12' as LocalDate;
const MINUTE = 60_000;
let owner: pg.Client;
let mp: FakeMp;

interface Hotel {
  tenantId: string;
  slug: string;
  typeId: string;
  planId: string;
}

/** Hotel do MP (conexão CONNECTED), reserva pelo site, R$ 250/noite, um quarto. */
async function hotel(tag: string): Promise<Hotel> {
  const suffix = `hook-${tag}-${randomUUID().slice(0, 6)}`;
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
    [reg.tenantId, sealSecret(`AT-${tag}`), new Date(NOW.getTime() + 100 * 24 * 60 * MINUTE)],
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
    last_synced_at: Date | null;
  }>(
    `select id, status::text, provider_payment_id, provider_status, last_synced_at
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

async function eventsOf(tenantId: string) {
  const { rows } = await owner.query<{
    data_id: string;
    topic: string;
    request_id: string;
    processed_at: Date | null;
    attempts: number;
    last_error: string | null;
  }>(
    `select data_id, topic, request_id, processed_at, attempts, last_error
       from webhook_event where tenant_id = $1 order by received_at`,
    [tenantId],
  );
  return rows;
}

async function audits(tenantId: string, action: string) {
  const { rows } = await owner.query(
    'select id from audit_log where tenant_id = $1 and action = $2',
    [tenantId, action],
  );
  return rows;
}

/** Cabeçalhos de uma notificação assinada como o MP assina. */
function signed(
  dataId: string,
  opts: { ts?: number; requestId?: string; secret?: string } = {},
): Record<string, string> {
  const ts = opts.ts ?? Date.now();
  const requestId = opts.requestId ?? randomUUID();
  const manifest = `id:${dataId};request-id:${requestId};ts:${ts};`;
  const v1 = createHmac('sha256', opts.secret ?? SECRET)
    .update(manifest)
    .digest('hex');
  return { 'x-signature': `ts=${ts},v1=${v1}`, 'x-request-id': requestId };
}

async function notify(
  tenantId: string,
  dataId: string,
  headers: Record<string, string>,
  opts: { type?: string; body?: string } = {},
): Promise<Response> {
  const type = opts.type ?? 'payment';
  const url = `http://localhost/api/webhooks/mercadopago/${tenantId}?data.id=${dataId}&type=${type}`;
  const body =
    opts.body ?? JSON.stringify({ action: `${type}.updated`, type, data: { id: dataId } });
  return webhookRoute(
    new Request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body,
    }),
    { params: Promise.resolve({ tenantId }) },
  );
}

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

describe('POST /api/webhooks/mercadopago/<tenantId>', () => {
  it('assinatura válida → 200, um webhook_event processado e a reserva CONFIRMED', async () => {
    const h = await hotel('ok');
    const { reservationId, mpId } = await book(h);
    mp.approve(mpId);

    const res = await notify(h.tenantId, mpId, signed(mpId));
    expect(res.status).toBe(200);

    expect(await reservationStatus(reservationId)).toBe('CONFIRMED');
    const events = await eventsOf(h.tenantId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ data_id: mpId, topic: 'payment', attempts: 1 });
    expect(events[0]!.processed_at).not.toBeNull();
    expect(events[0]!.last_error).toBeNull();
    // O status veio do GET com o token do hotel, não do corpo.
    expect(mp.callsTo('getPayment').map((c) => c.accessToken)).toEqual(['AT-ok']);
  });

  it('a mesma notificação duas vezes: um evento, um efeito, sem nova consulta ao MP', async () => {
    const h = await hotel('dup');
    const { mpId } = await book(h);
    mp.approve(mpId);
    const headers = signed(mpId);

    expect((await notify(h.tenantId, mpId, headers)).status).toBe(200);
    expect((await notify(h.tenantId, mpId, headers)).status).toBe(200);

    expect(await eventsOf(h.tenantId)).toHaveLength(1);
    expect(await audits(h.tenantId, 'payment.approved')).toHaveLength(1);
    expect(await audits(h.tenantId, 'reservation.deposit_confirmed')).toHaveLength(1);
    expect(mp.callsTo('getPayment')).toHaveLength(1);
  });

  it('assinatura errada → 401, nenhuma linha e nenhuma consulta ao MP', async () => {
    const h = await hotel('bad');
    const { reservationId, mpId } = await book(h);
    mp.approve(mpId);

    const res = await notify(h.tenantId, mpId, signed(mpId, { secret: 'outro-segredo' }));
    expect(res.status).toBe(401);
    // Sem cabeçalhos também.
    expect((await notify(h.tenantId, mpId, {})).status).toBe(401);
    // Assinado para outro id que não o da query.
    expect((await notify(h.tenantId, mpId, signed('999'))).status).toBe(401);

    expect(await eventsOf(h.tenantId)).toHaveLength(0);
    expect(await reservationStatus(reservationId)).toBe('PENDING');
    expect(mp.callsTo('getPayment')).toHaveLength(0);
  });

  it('ts com mais de 5 minutos → 401', async () => {
    const h = await hotel('old');
    const { mpId } = await book(h);
    mp.approve(mpId);

    const res = await notify(h.tenantId, mpId, signed(mpId, { ts: Date.now() - 6 * MINUTE }));
    expect(res.status).toBe(401);
    expect(await eventsOf(h.tenantId)).toHaveLength(0);
  });

  it('URL do hotel A com o pagamento do hotel B → 200 e nada muda nos dois (Review Focus 3)', async () => {
    const a = await hotel('rf3a');
    const b = await hotel('rf3b');
    const ra = await book(a);
    const rb = await book(b);
    mp.approve(rb.mpId);

    const res = await notify(a.tenantId, rb.mpId, signed(rb.mpId));
    expect(res.status).toBe(200);

    expect(await reservationStatus(ra.reservationId)).toBe('PENDING');
    expect(await reservationStatus(rb.reservationId)).toBe('PENDING');
    expect((await paymentsOf(ra.reservationId))[0]).toMatchObject({
      status: 'PENDING',
      last_synced_at: null,
    });
    expect((await paymentsOf(rb.reservationId))[0]).toMatchObject({
      status: 'PENDING',
      provider_status: 'pending',
      last_synced_at: null,
    });
    // Nem o token de A nem o de B consultaram o MP: o id não é de A.
    expect(mp.callsTo('getPayment')).toHaveLength(0);
    expect(await audits(a.tenantId, 'payment.approved')).toHaveLength(0);
    expect(await audits(b.tenantId, 'payment.approved')).toHaveLength(0);
    expect(await eventsOf(b.tenantId)).toHaveLength(0);
  });

  it('tenant uuid desconhecido → 200 sem efeito; não-uuid → 200 sem efeito', async () => {
    const ghost = randomUUID();
    expect((await notify(ghost, '123', signed('123'))).status).toBe(200);
    const { rows } = await owner.query('select 1 from webhook_event where tenant_id = $1', [ghost]);
    expect(rows).toHaveLength(0);

    expect((await notify('nao-e-uuid', '123', signed('123'))).status).toBe(200);
    expect(mp.calls).toHaveLength(0);
  });

  it('tópico que não é payment: guardado e ignorado (sem consulta ao MP)', async () => {
    const h = await hotel('topic');
    const res = await notify(h.tenantId, '777', signed('777'), { type: 'merchant_order' });
    expect(res.status).toBe(200);
    const events = await eventsOf(h.tenantId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ topic: 'merchant_order', data_id: '777' });
    expect(events[0]!.processed_at).not.toBeNull();
    expect(mp.calls).toHaveLength(0);
  });

  it('id só no corpo (sem data.id na query) também é aceito', async () => {
    const h = await hotel('body');
    const { reservationId, mpId } = await book(h);
    mp.approve(mpId);
    const headers = signed(mpId);
    const res = await webhookRoute(
      new Request(`http://localhost/api/webhooks/mercadopago/${h.tenantId}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ type: 'payment', data: { id: mpId } }),
      }),
      { params: Promise.resolve({ tenantId: h.tenantId }) },
    );
    expect(res.status).toBe(200);
    expect(await reservationStatus(reservationId)).toBe('CONFIRMED');
  });

  it('corpo acima de 64 KB → 413, sem linha', async () => {
    const h = await hotel('big');
    const res = await notify(h.tenantId, '123', signed('123'), {
      body: JSON.stringify({ type: 'payment', data: { id: '123' }, pad: 'x'.repeat(70_000) }),
    });
    expect(res.status).toBe(413);
    expect(await eventsOf(h.tenantId)).toHaveLength(0);
  });

  it('MP fora do ar durante a sincronização: 200, evento pendente com attempts 1 e o código do erro (T6-3)', async () => {
    const h = await hotel('down');
    const { reservationId, mpId } = await book(h);
    mp.approve(mpId);
    mp.failNext('UNAVAILABLE');

    const res = await notify(h.tenantId, mpId, signed(mpId));
    expect(res.status).toBe(200);

    const events = await eventsOf(h.tenantId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ processed_at: null, attempts: 1, last_error: 'UNAVAILABLE' });
    expect(await reservationStatus(reservationId)).toBe('PENDING');
  });

  it('token recusado (401) na sincronização: 200, evento pendente e a conexão NEEDS_RECONNECT (T6-3)', async () => {
    const h = await hotel('unauth');
    const { mpId } = await book(h);
    mp.failNext('UNAUTHORIZED');

    expect((await notify(h.tenantId, mpId, signed(mpId))).status).toBe(200);
    expect((await eventsOf(h.tenantId))[0]).toMatchObject({
      processed_at: null,
      attempts: 1,
      last_error: 'UNAUTHORIZED',
    });
    const { rows } = await owner.query<{ status: string }>(
      'select status::text from mp_connection where tenant_id = $1',
      [h.tenantId],
    );
    expect(rows[0]!.status).toBe('NEEDS_RECONNECT');
  });
});

describe('rota de status com Pix do MP (conferência na tela do hóspede)', () => {
  async function poll(slug: string, token: string) {
    return statusRoute(new Request('http://localhost/x'), {
      params: Promise.resolve({ tenantSlug: slug, token }),
    });
  }

  it('Pix aprovado no MP → responde CONFIRMED na mesma chamada; outra em 10 s não consulta o MP', async () => {
    const h = await hotel('poll');
    const { token, mpId } = await book(h);
    mp.approve(mpId);
    requestHeaders = new Headers({ 'x-real-ip': `teste-${randomUUID()}` });

    const first = await poll(h.slug, token);
    expect(first.status).toBe(200);
    expect(((await first.json()) as { status: string }).status).toBe('CONFIRMED');
    expect(mp.callsTo('getPayment')).toHaveLength(1);

    const second = await poll(h.slug, token);
    expect(((await second.json()) as { status: string }).status).toBe('CONFIRMED');
    expect(mp.callsTo('getPayment')).toHaveLength(1);
  });

  it('Pix ainda pendente: a segunda consulta em menos de 10 s não chama o MP', async () => {
    const h = await hotel('throttle');
    const { token } = await book(h);
    requestHeaders = new Headers({ 'x-real-ip': `teste-${randomUUID()}` });

    expect(((await (await poll(h.slug, token)).json()) as { status: string }).status).toBe(
      'PENDING',
    );
    expect(((await (await poll(h.slug, token)).json()) as { status: string }).status).toBe(
      'PENDING',
    );
    expect(mp.callsTo('getPayment')).toHaveLength(1);
  });

  it('consulta já feita há mais de 10 s volta a consultar o MP', async () => {
    const h = await hotel('stale');
    const { token, reservationId, mpId } = await book(h);
    await owner.query(
      `update payment set last_synced_at = now() - interval '11 seconds' where reservation_id = $1`,
      [reservationId],
    );
    mp.approve(mpId);
    requestHeaders = new Headers({ 'x-real-ip': `teste-${randomUUID()}` });

    expect(((await (await poll(h.slug, token)).json()) as { status: string }).status).toBe(
      'CONFIRMED',
    );
    expect(mp.callsTo('getPayment')).toHaveLength(1);
  });

  it('MP fora do ar: nunca 500, responde o estado atual (T6-3)', async () => {
    const h = await hotel('polldown');
    const { token, mpId } = await book(h);
    mp.approve(mpId);
    mp.failNext('UNAVAILABLE');
    requestHeaders = new Headers({ 'x-real-ip': `teste-${randomUUID()}` });

    const res = await poll(h.slug, token);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { status: string }).status).toBe('PENDING');
  });
});
