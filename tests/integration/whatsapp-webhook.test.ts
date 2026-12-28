import { createHmac, randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { getEnv } from '@/env';
import { GET, POST } from '@/app/api/webhooks/whatsapp/route';
import { createRoomType } from '@/modules/inventory/inventory';
import { createDeskReservation } from '@/modules/reservations/desk';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { FakeWhatsApp, type MetaWebhookBody } from '@/modules/whatsapp/api/fake-client';
import { setWhatsAppClientForTests } from '@/modules/whatsapp/api/get-client';
import { db } from '@/server/db/client';
import type { OwnerQuery } from '@/server/db/owner';
import type { EmailSender } from '@/server/email/email';
import { lookupHash } from '@/server/security/secrets';
import { runMessagesSend } from '@/worker/jobs/messages-send';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner, deleteTenantAsOwner } from '../setup/factories';

const KEY = randomBytes(32).toString('base64');
process.env.PAYMENTS_ENCRYPTION_KEY = KEY;

const SECRET = 'segredo-do-app-meta';
const VERIFY_TOKEN = 'token-de-verificacao';
const PASSWORD = 'senha-super-segura';
/** Número só deste arquivo: o lookup da mensagem recebida varre o banco inteiro. */
const PHONE = '+5511976543210';
const WA_ID = '5511976543210';
/** O mesmo celular como a Meta costuma mandar no `from` (sem o nono dígito). */
const WA_FROM_OLD = '551176543210';
const UNKNOWN_WA_ID = '5511955550123';
const CONTACT = '+5511999990000';
const URL_BASE = 'http://localhost:3000/api/webhooks/whatsapp';

let owner: pg.Client;
let tenants: string[] = [];
let fake: FakeWhatsApp;
const previousEnv = {
  secret: process.env.WHATSAPP_APP_SECRET,
  verify: process.env.WHATSAPP_VERIFY_TOKEN,
};

const noEmail: EmailSender = { async send() {} };

function only(...tenantIds: string[]): OwnerQuery {
  return {
    async query<R extends Record<string, unknown>>() {
      return { rows: tenantIds.map((id) => ({ id })) as unknown as R[] };
    },
  };
}

/** Hotel com WhatsApp de contato e uma reserva confirmada: a confirmação fica QUEUED. */
async function confirmedReservation(): Promise<{
  tenantId: string;
  reservationId: string;
  guestId: string;
  hotelName: string;
}> {
  const suffix = `wawh-${randomUUID().slice(0, 8)}`;
  const email = `${suffix}@example.com`;
  const slug = `hotel-${suffix}`;
  const hotelName = `Hotel ${suffix}`;
  const reg = await registerHotel({
    acceptTerms: true,
    ownerName: 'Maria Souza',
    email,
    password: PASSWORD,
    hotelName,
    slug,
  });
  tenants.push(reg.tenantId);
  const headers = await signInHeaders(email, PASSWORD);
  const type = await createRoomType(headers, slug, {
    name: 'Standard',
    baseOccupancy: 2,
    maxOccupancy: 3,
    basePrice: 25000,
  });
  await owner.query(
    `insert into tenant_settings (tenant_id, whatsapp_contact, updated_at) values ($1, $2, now())`,
    [reg.tenantId, CONTACT],
  );
  const { rows } = await owner.query<{ id: string }>(
    'select id from rate_plan where room_type_id = $1',
    [type.id],
  );
  const roomId = (await createRoomAsOwner(owner, reg.tenantId, type.id)).id;
  const { reservationId } = await createDeskReservation(headers, slug, {
    guest: { name: 'Carlos Pereira da Silva', phone: PHONE },
    stays: [
      {
        roomId,
        ratePlanId: rows[0]!.id,
        checkIn: '2034-02-10',
        checkOut: '2034-02-12',
        adults: 1,
      },
    ],
    awaitDeposit: false,
    whatsappOptIn: true,
  });
  const guest = await owner.query<{ guest_id: string }>(
    'select guest_id from reservation where id = $1',
    [reservationId],
  );
  return { tenantId: reg.tenantId, reservationId, guestId: guest.rows[0]!.guest_id, hotelName };
}

interface LogRow {
  id: string;
  status: string;
  template: string;
  guest_id: string | null;
  provider_message_id: string | null;
  delivered_at: Date | null;
  read_at: Date | null;
  failed_at: Date | null;
  pricing_category: string | null;
  meta_code: string | null;
  idempotency_key: string;
}

async function whatsappRow(reservationId: string): Promise<LogRow> {
  const { rows } = await owner.query<LogRow>(
    `select id, status::text, template, guest_id, provider_message_id, delivered_at, read_at,
            failed_at, pricing_category, meta_code, idempotency_key
       from message_log where reservation_id = $1 and channel = 'WHATSAPP'`,
    [reservationId],
  );
  if (!rows[0]) throw new Error('sem linha de WhatsApp');
  return rows[0];
}

async function sessionRows(tenantId: string): Promise<LogRow[]> {
  const { rows } = await owner.query<LogRow>(
    `select id, status::text, template, guest_id, provider_message_id, delivered_at, read_at,
            failed_at, pricing_category, meta_code, idempotency_key
       from message_log where tenant_id = $1 and reservation_id is null order by created_at`,
    [tenantId],
  );
  return rows;
}

/** Envia a confirmação QUEUED do hotel e devolve o `wamid` gravado. */
async function sendQueued(tenantId: string, reservationId: string): Promise<string> {
  await runMessagesSend({ now: () => new Date(), whatsapp: fake, email: noEmail }, only(tenantId));
  const row = await whatsappRow(reservationId);
  expect(row.status).toBe('SENT');
  return row.provider_message_id!;
}

function encode(body: unknown): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(JSON.stringify(body));
}

function sign(raw: Uint8Array, secret = SECRET): string {
  return `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
}

async function post(body: unknown, opts: { secret?: string } = {}): Promise<Response> {
  const raw = encode(body);
  return POST(
    new Request(URL_BASE, {
      method: 'POST',
      body: raw,
      headers: {
        'content-type': 'application/json',
        'x-hub-signature-256': sign(raw, opts.secret),
      },
    }),
  );
}

/** O corpo de um status `sent` atrasado (o fake só monta delivered/read/failed). */
function lateSent(messageId: string): MetaWebhookBody {
  const body = fake.read(messageId);
  body.entry[0]!.changes[0]!.value.statuses![0]!.status = 'sent';
  return body;
}

beforeAll(async () => {
  // O env validado fica em cache antes das variáveis do webhook (só duas das quatro).
  getEnv();
  owner = new pg.Client(ownerUrl());
  await owner.connect();
  process.env.WHATSAPP_APP_SECRET = SECRET;
  process.env.WHATSAPP_VERIFY_TOKEN = VERIFY_TOKEN;
});

afterEach(async () => {
  setWhatsAppClientForTests(null);
  process.env.PAYMENTS_ENCRYPTION_KEY = KEY;
  for (const id of tenants) await deleteTenantAsOwner(owner, id);
  tenants = [];
  const lookups = [lookupHash(WA_ID), lookupHash(UNKNOWN_WA_ID)];
  await owner.query('delete from whatsapp_suppression where to_lookup = any($1)', [lookups]);
  await owner.query('delete from rate_limit_hit where key = any($1)', [
    lookups.map((l) => `wa:autoreply:${l}`),
  ]);
});

afterAll(async () => {
  if (previousEnv.secret === undefined) delete process.env.WHATSAPP_APP_SECRET;
  else process.env.WHATSAPP_APP_SECRET = previousEnv.secret;
  if (previousEnv.verify === undefined) delete process.env.WHATSAPP_VERIFY_TOKEN;
  else process.env.WHATSAPP_VERIFY_TOKEN = previousEnv.verify;
  await owner.end();
  await db.$disconnect();
});

/** Cada teste: um fake novo, numa faixa de ids própria (`provider_message_id` é único). */
function setup(): void {
  fake = new FakeWhatsApp(Math.floor(Math.random() * 1_000_000) * 1000);
  setWhatsAppClientForTests(fake);
}

describe('GET /api/webhooks/whatsapp: verificação da Meta', () => {
  it('token certo → 200 com o challenge em texto puro', async () => {
    const res = await GET(
      new Request(
        `${URL_BASE}?hub.mode=subscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=1158201444`,
      ),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/plain');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.text()).toBe('1158201444');
  });

  it('token errado, modo errado ou sem token → 403', async () => {
    for (const query of [
      `hub.mode=subscribe&hub.verify_token=outro-token&hub.challenge=1`,
      `hub.mode=unsubscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=1`,
      `hub.mode=subscribe&hub.challenge=1`,
    ]) {
      const res = await GET(new Request(`${URL_BASE}?${query}`));
      expect(res.status).toBe(403);
      expect(await res.text()).not.toContain('1');
    }
  });
});

describe('POST /api/webhooks/whatsapp: assinatura e tamanho', () => {
  it('assinatura errada → 401 e nada muda no banco', async () => {
    setup();
    const { tenantId, reservationId } = await confirmedReservation();
    const wamid = await sendQueued(tenantId, reservationId);
    const sentBefore = fake.sent.length;

    expect((await post(fake.deliver(wamid), { secret: 'outro-segredo' })).status).toBe(401);
    expect((await post(fake.receive(WA_ID, 'PARAR'), { secret: 'outro-segredo' })).status).toBe(
      401,
    );
    const unsigned = await POST(
      new Request(URL_BASE, { method: 'POST', body: encode(fake.deliver(wamid)) }),
    );
    expect(unsigned.status).toBe(401);

    expect((await whatsappRow(reservationId)).status).toBe('SENT');
    const suppressed = await owner.query(
      'select 1 from whatsapp_suppression where to_lookup = $1',
      [lookupHash(WA_ID)],
    );
    expect(suppressed.rowCount).toBe(0);
    expect(await sessionRows(tenantId)).toEqual([]);
    expect(fake.sent).toHaveLength(sentBefore);
  });

  it('sem WHATSAPP_APP_SECRET → 401', async () => {
    setup();
    delete process.env.WHATSAPP_APP_SECRET;
    try {
      expect((await post(fake.receive(WA_ID, 'PARAR'))).status).toBe(401);
    } finally {
      process.env.WHATSAPP_APP_SECRET = SECRET;
    }
  });

  it('corpo acima de 4 MB → 413', async () => {
    const res = await POST(
      new Request(URL_BASE, {
        method: 'POST',
        body: new Uint8Array(4 * 1024 * 1024 + 1),
        headers: { 'x-hub-signature-256': 'sha256=00' },
      }),
    );
    expect(res.status).toBe(413);
  });

  it('assinado mas fora do formato → 200 sem efeito', async () => {
    const raw = new TextEncoder().encode('isto não é json');
    const res = await POST(
      new Request(URL_BASE, {
        method: 'POST',
        body: raw,
        headers: { 'x-hub-signature-256': sign(raw) },
      }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });
});

describe('POST /api/webhooks/whatsapp: status de entrega', () => {
  it('delivered → DELIVERED com a categoria; sent atrasado não volta', async () => {
    setup();
    const { tenantId, reservationId } = await confirmedReservation();
    const wamid = await sendQueued(tenantId, reservationId);

    expect((await post(fake.deliver(wamid))).status).toBe(200);
    let row = await whatsappRow(reservationId);
    expect(row.status).toBe('DELIVERED');
    expect(row.delivered_at).not.toBeNull();
    expect(row.pricing_category).toBe('utility');

    expect((await post(lateSent(wamid))).status).toBe(200);
    row = await whatsappRow(reservationId);
    expect(row.status).toBe('DELIVERED');

    expect((await post(fake.read(wamid))).status).toBe(200);
    row = await whatsappRow(reservationId);
    expect(row.status).toBe('READ');
    expect(row.read_at).not.toBeNull();

    // failed depois de lida: ignorado.
    expect((await post(fake.fail(wamid, 131026))).status).toBe(200);
    expect((await whatsappRow(reservationId)).status).toBe('READ');
  });

  it('failed → FAILED com o código da Meta', async () => {
    setup();
    const { tenantId, reservationId } = await confirmedReservation();
    const wamid = await sendQueued(tenantId, reservationId);

    expect((await post(fake.fail(wamid, 131026))).status).toBe(200);
    const row = await whatsappRow(reservationId);
    expect(row.status).toBe('FAILED');
    expect(row.failed_at).not.toBeNull();
    expect(row.meta_code).toBe('131026');

    // FAILED é final.
    expect((await post(fake.deliver(wamid))).status).toBe(200);
    expect((await whatsappRow(reservationId)).status).toBe('FAILED');
  });

  it('dois status num POST, um de wamid desconhecido → o conhecido é aplicado, 200 (Review Focus 5)', async () => {
    setup();
    const { tenantId, reservationId } = await confirmedReservation();
    const wamid = await sendQueued(tenantId, reservationId);

    const body = fake.deliver(wamid);
    const known = body.entry[0]!.changes[0]!.value.statuses![0]!;
    body.entry[0]!.changes[0]!.value.statuses = [{ ...known, id: 'wamid.DE-OUTRO-APP-123' }, known];

    expect((await post(body)).status).toBe(200);
    expect((await whatsappRow(reservationId)).status).toBe('DELIVERED');
  });
});

describe('POST /api/webhooks/whatsapp: mensagens recebidas', () => {
  it('PARAR vale para todos os hotéis: supressão, fila cancelada nos dois e confirmação enviada', async () => {
    setup();
    const a = await confirmedReservation();
    const b = await confirmedReservation();
    expect((await whatsappRow(a.reservationId)).status).toBe('QUEUED');
    expect((await whatsappRow(b.reservationId)).status).toBe('QUEUED');

    // A Meta manda o celular sem o nono dígito: o hash tem de casar mesmo assim.
    expect((await post(fake.receive(WA_FROM_OLD, '  párar '))).status).toBe(200);

    const suppressed = await owner.query(
      'select 1 from whatsapp_suppression where to_lookup = $1',
      [lookupHash(WA_ID)],
    );
    expect(suppressed.rowCount).toBe(1);
    expect((await whatsappRow(a.reservationId)).status).toBe('CANCELLED');
    expect((await whatsappRow(b.reservationId)).status).toBe('CANCELLED');

    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]!.to).toBe(WA_ID);
    expect(fake.sent[0]!.body).toContain('não vai mais receber avisos');

    // Registrada no hotel da mensagem mais recente (b), já com o status final.
    const logged = await sessionRows(b.tenantId);
    expect(logged).toHaveLength(1);
    expect(logged[0]!.template).toBe('opt_out_confirmacao');
    expect(logged[0]!.status).toBe('SENT');
    expect(logged[0]!.guest_id).toBe(b.guestId);
    expect(logged[0]!.provider_message_id).toBe(fake.sent[0]!.messageId);
    expect(logged[0]!.idempotency_key).toMatch(
      new RegExp(`^opt_out_confirmacao:${lookupHash(WA_ID)}:wamid\\.FAKE-IN-\\d+$`),
    );
    expect(await sessionRows(a.tenantId)).toEqual([]);
  });

  it('PARAR repetido pela Meta (mesmo id) não manda a confirmação de novo', async () => {
    setup();
    await confirmedReservation();
    const body = fake.receive(WA_ID, 'STOP');
    expect((await post(body)).status).toBe(200);
    expect((await post(body)).status).toBe(200);
    expect(fake.sent).toHaveLength(1);
  });

  it('PARAR de número sem hotel: supressão gravada, confirmação enviada, nada no message_log', async () => {
    setup();
    expect((await post(fake.receive(UNKNOWN_WA_ID, 'Sair'))).status).toBe(200);
    const suppressed = await owner.query(
      'select 1 from whatsapp_suppression where to_lookup = $1',
      [lookupHash(UNKNOWN_WA_ID)],
    );
    expect(suppressed.rowCount).toBe(1);
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]!.to).toBe(UNKNOWN_WA_ID);
    const logged = await owner.query('select 1 from message_log where to_lookup = $1', [
      lookupHash(UNKNOWN_WA_ID),
    ]);
    expect(logged.rowCount).toBe(0);
  });

  it('VOLTAR apaga a supressão e confirma', async () => {
    setup();
    const { tenantId } = await confirmedReservation();
    await post(fake.receive(WA_ID, 'PARAR'));
    expect((await post(fake.receive(WA_ID, 'voltar'))).status).toBe(200);

    const { rows } = await owner.query<{ s: boolean }>(
      'select public.whatsapp_is_suppressed($1) as s',
      [lookupHash(WA_ID)],
    );
    expect(rows[0]!.s).toBe(false);
    expect(fake.sent).toHaveLength(2);
    expect(fake.sent[1]!.body).toContain('voltou a receber avisos');
    const logged = await sessionRows(tenantId);
    expect(logged.map((r) => r.template)).toEqual(['opt_out_confirmacao', 'opt_in_confirmacao']);
  });

  it('"oi" duas vezes no dia → uma resposta automática, registrada com o guestId', async () => {
    setup();
    const { tenantId, guestId, hotelName } = await confirmedReservation();

    expect((await post(fake.receive(WA_ID, 'oi segredo-do-hospede-xyz'))).status).toBe(200);
    expect((await post(fake.receive(WA_ID, 'oi de novo'))).status).toBe(200);

    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]!.to).toBe(WA_ID);
    expect(fake.sent[0]!.body).toContain(hotelName);
    expect(fake.sent[0]!.body).toContain('https://wa.me/5511999990000');

    const logged = await sessionRows(tenantId);
    expect(logged).toHaveLength(1);
    expect(logged[0]!.template).toBe('resposta_automatica');
    expect(logged[0]!.status).toBe('SENT');
    expect(logged[0]!.guest_id).toBe(guestId);

    // Nenhuma coluna do message_log guarda o texto recebido.
    const dump = await owner.query<{ j: string }>(
      'select row_to_json(m)::text as j from message_log m where tenant_id = $1',
      [tenantId],
    );
    for (const { j } of dump.rows) {
      expect(j).not.toContain('segredo-do-hospede');
      expect(j).not.toContain('oi de novo');
    }
  });

  it('resposta automática que a Meta recusa → registrada FAILED com o código', async () => {
    setup();
    const { tenantId } = await confirmedReservation();
    fake.failNext('RECIPIENT', 131047);

    expect((await post(fake.receive(WA_ID, 'bom dia'))).status).toBe(200);

    const logged = await sessionRows(tenantId);
    expect(logged).toHaveLength(1);
    expect(logged[0]!.template).toBe('resposta_automatica');
    expect(logged[0]!.status).toBe('FAILED');
    expect(logged[0]!.meta_code).toBe('131047');
  });

  it('"oi" de número desconhecido → nada enviado, nada gravado', async () => {
    setup();
    const { tenantId } = await confirmedReservation();
    expect((await post(fake.receive(UNKNOWN_WA_ID, 'oi'))).status).toBe(200);
    expect(fake.sent).toEqual([]);
    expect(await sessionRows(tenantId)).toEqual([]);
    const logged = await owner.query('select 1 from message_log where to_lookup = $1', [
      lookupHash(UNKNOWN_WA_ID),
    ]);
    expect(logged.rowCount).toBe(0);
  });
});
