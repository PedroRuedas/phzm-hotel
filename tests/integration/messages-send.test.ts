import { randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { anonymizeGuestsCore } from '@/modules/guests/lgpd';
import { createRoomType } from '@/modules/inventory/inventory';
import { createDeskReservation } from '@/modules/reservations/desk';
import { registerHotel } from '@/modules/tenants/register-hotel';
import type { SendTemplateInput, WhatsAppClient } from '@/modules/whatsapp/api/client';
import { FakeWhatsApp } from '@/modules/whatsapp/api/fake-client';
import { setWhatsAppClientForTests } from '@/modules/whatsapp/api/get-client';
import { db } from '@/server/db/client';
import type { OwnerQuery } from '@/server/db/owner';
import { withTenant } from '@/server/db/tenant';
import { sentEmails, type EmailMessage, type EmailSender } from '@/server/email/email';
import { lookupHash } from '@/server/security/secrets';
import { runMessagesSend } from '@/worker/jobs/messages-send';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner, deleteTenantAsOwner } from '../setup/factories';

// O Sentry do worker: o job manda só o código (`new Error('WA_TEMPLATE')`), nunca valores.
const { reportJobError } = vi.hoisted(() => ({ reportJobError: vi.fn() }));
vi.mock('@/worker/sentry', () => ({ reportJobError }));

/** Os códigos que foram ao Sentry, e o que mais foi junto (para provar que nada pessoal foi). */
function sentryCalls(): { message: string; dump: string }[] {
  return reportJobError.mock.calls.map(([queue, error]) => ({
    message: error instanceof Error ? error.message : String(error),
    dump: JSON.stringify([queue, error, error instanceof Error ? error.stack : null]),
  }));
}

const KEY = randomBytes(32).toString('base64');
process.env.PAYMENTS_ENCRYPTION_KEY = KEY;

const PASSWORD = 'senha-super-segura';
/** Quando a reserva nasce confirmada (a linha entra na fila com `next_attempt_at` = isto). */
const QUEUED_AT = new Date('2034-02-01T15:00:00.000Z');
/** Quando o job roda. */
const NOW = new Date('2034-02-01T15:01:00.000Z');
const PHONE = '+5511987654321';
const WA_ID = '5511987654321';
const NEW_PHONE = '+5521998887766';
const NEW_WA_ID = '5521998887766';
const EMAIL = 'carlos.pereira@example.com';
let owner: pg.Client;
let tenants: string[] = [];
let fake: FakeWhatsApp;
let emails: EmailMessage[];
let emailSender: EmailSender;

/** Só os hotéis do teste, na ordem dada (o job percorre o banco inteiro). */
function only(...tenantIds: string[]): OwnerQuery {
  return {
    async query<R extends Record<string, unknown>>() {
      return { rows: tenantIds.map((id) => ({ id })) as unknown as R[] };
    },
  };
}

/**
 * Hotel com WhatsApp de contato e uma reserva de balcão que nasce confirmada, com autorização de
 * WhatsApp, telefone e e-mail: a confirmação entra na fila por WhatsApp e por e-mail.
 */
async function confirmedReservation(
  opts: { email?: string } = {},
): Promise<{ tenantId: string; reservationId: string; guestId: string }> {
  const suffix = `send-${randomUUID().slice(0, 8)}`;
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
    [reg.tenantId, '+5511999990000'],
  );
  const { rows } = await owner.query<{ id: string }>(
    'select id from rate_plan where room_type_id = $1',
    [type.id],
  );
  const roomId = (await createRoomAsOwner(owner, reg.tenantId, type.id)).id;
  const { reservationId } = await createDeskReservation(
    headers,
    slug,
    {
      guest: { name: 'Carlos Pereira da Silva', phone: PHONE, email: opts.email ?? EMAIL },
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
    },
    { now: () => QUEUED_AT },
  );
  const guest = await owner.query<{ guest_id: string }>(
    'select guest_id from reservation where id = $1',
    [reservationId],
  );
  return { tenantId: reg.tenantId, reservationId, guestId: guest.rows[0]!.guest_id };
}

interface Row {
  id: string;
  channel: 'WHATSAPP' | 'EMAIL';
  status: string;
  provider_message_id: string | null;
  attempts: number;
  next_attempt_at: Date;
  last_error: string | null;
  meta_code: string | null;
  to_lookup: string | null;
  to_last4: string | null;
  sent_at: Date | null;
  failed_at: Date | null;
}

async function rowsOf(reservationId: string): Promise<{ WHATSAPP: Row; EMAIL?: Row }> {
  const { rows } = await owner.query<Row>(
    `select id, channel::text, status::text, provider_message_id, attempts, next_attempt_at,
            last_error, meta_code, to_lookup, to_last4, sent_at, failed_at
       from message_log where reservation_id = $1`,
    [reservationId],
  );
  const wa = rows.find((r) => r.channel === 'WHATSAPP');
  if (!wa) throw new Error('sem linha de WhatsApp');
  return { WHATSAPP: wa, EMAIL: rows.find((r) => r.channel === 'EMAIL') };
}

function deps(now: Date = NOW) {
  return { now: () => now, whatsapp: fake, email: emailSender };
}

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterEach(async () => {
  reportJobError.mockClear();
  setWhatsAppClientForTests(null);
  process.env.PAYMENTS_ENCRYPTION_KEY = KEY;
  // `provider_message_id` é único no banco inteiro e cada teste começa um fake novo.
  for (const id of tenants) await deleteTenantAsOwner(owner, id);
  tenants = [];
  await owner.query('delete from whatsapp_suppression where to_lookup = any($1)', [
    [lookupHash(WA_ID), lookupHash(NEW_WA_ID)],
  ]);
});

afterAll(async () => {
  await owner.end();
  await db.$disconnect();
});

/** Cada teste: um fake novo, já ligado na hora de enfileirar (senão não há linha de WhatsApp). */
function setup(): void {
  fake = new FakeWhatsApp();
  setWhatsAppClientForTests(fake);
  emails = [];
  emailSender = {
    async send(msg) {
      emails.push(msg);
    },
  };
}

describe('messages.send: envio', () => {
  it('envia a linha da fila pelo WhatsApp e pelo e-mail e grava SENT', async () => {
    setup();
    const { tenantId, reservationId } = await confirmedReservation();

    const result = await runMessagesSend(deps(), only(tenantId));

    expect(result).toEqual({ sent: 2, failed: 0, cancelled: 0 });
    const { WHATSAPP, EMAIL: mail } = await rowsOf(reservationId);
    expect(WHATSAPP.status).toBe('SENT');
    expect(WHATSAPP.provider_message_id).toBe('wamid.FAKE-1');
    expect(WHATSAPP.sent_at?.toISOString()).toBe(NOW.toISOString());
    expect(WHATSAPP.attempts).toBe(1);
    expect(WHATSAPP.last_error).toBeNull();
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]!.to).toBe(WA_ID);
    expect(fake.sent[0]!.template).toBe('reserva_confirmada');
    expect(JSON.stringify(fake.sent[0]!.components)).toContain('Carlos');

    expect(mail?.status).toBe('SENT');
    expect(emails).toHaveLength(1);
    expect(emails[0]!.to).toBe(EMAIL);
    expect(emails[0]!.idempotencyKey).toBe(mail?.id);
    expect(emails[0]!.subject).toContain('confirmada');

    // Nada mais na fila: a segunda passada não reenvia.
    expect(await runMessagesSend(deps(), only(tenantId))).toEqual({
      sent: 0,
      failed: 0,
      cancelled: 0,
    });
    expect(fake.sent).toHaveLength(1);
  });

  it('opt-out depois de enfileirar: CANCELLED OPT_OUT, sem chamar a Meta (Review Focus 3)', async () => {
    setup();
    const { tenantId, reservationId, guestId } = await confirmedReservation();
    await owner.query('update guest set whatsapp_opt_out_at = $2 where id = $1', [
      guestId,
      new Date(QUEUED_AT.getTime() + 1000),
    ]);

    const result = await runMessagesSend(deps(), only(tenantId));

    const { WHATSAPP, EMAIL: mail } = await rowsOf(reservationId);
    expect(WHATSAPP.status).toBe('CANCELLED');
    expect(WHATSAPP.last_error).toBe('OPT_OUT');
    expect(fake.sent).toEqual([]);
    // O e-mail é aviso da reserva: não depende da autorização do WhatsApp.
    expect(mail?.status).toBe('SENT');
    expect(result).toEqual({ sent: 1, failed: 0, cancelled: 1 });
  });

  it('número entrou na supressão depois de enfileirar: CANCELLED SUPPRESSED', async () => {
    setup();
    const { tenantId, reservationId } = await confirmedReservation();
    // Direto na tabela: `whatsapp_suppress` já cancelaria a linha QUEUED sozinha; aqui o job é
    // quem precisa reler a supressão (ex.: a linha já estava SENDING).
    await owner.query('insert into whatsapp_suppression (to_lookup) values ($1)', [
      lookupHash(WA_ID),
    ]);

    await runMessagesSend(deps(), only(tenantId));

    const { WHATSAPP } = await rowsOf(reservationId);
    expect(WHATSAPP.status).toBe('CANCELLED');
    expect(WHATSAPP.last_error).toBe('SUPPRESSED');
    expect(fake.sent).toEqual([]);
  });

  it('telefone mudou depois de enfileirar: envia para o número novo', async () => {
    setup();
    const { tenantId, reservationId, guestId } = await confirmedReservation();
    await owner.query('update guest set phone = $2 where id = $1', [guestId, NEW_PHONE]);

    await runMessagesSend(deps(), only(tenantId));

    const { WHATSAPP } = await rowsOf(reservationId);
    expect(WHATSAPP.status).toBe('SENT');
    expect(fake.sent.map((s) => s.to)).toEqual([NEW_WA_ID]);
    expect(WHATSAPP.to_lookup).toBe(lookupHash(NEW_WA_ID));
    expect(WHATSAPP.to_last4).toBe('7766');
  });

  it('telefone apagado depois de enfileirar: CANCELLED NO_PHONE', async () => {
    setup();
    const { tenantId, reservationId, guestId } = await confirmedReservation();
    await owner.query('update guest set phone = null where id = $1', [guestId]);

    await runMessagesSend(deps(), only(tenantId));

    const { WHATSAPP } = await rowsOf(reservationId);
    expect(WHATSAPP.status).toBe('CANCELLED');
    expect(WHATSAPP.last_error).toBe('NO_PHONE');
    expect(fake.sent).toEqual([]);
  });

  it('hóspede anonimizado depois de enfileirar: os dois canais CANCELLED ANONYMIZED', async () => {
    setup();
    const { tenantId, reservationId, guestId } = await confirmedReservation();
    await owner.query('update guest set anonymized_at = $2 where id = $1', [guestId, QUEUED_AT]);

    await runMessagesSend(deps(), only(tenantId));

    const { WHATSAPP, EMAIL: mail } = await rowsOf(reservationId);
    expect([WHATSAPP.status, WHATSAPP.last_error]).toEqual(['CANCELLED', 'ANONYMIZED']);
    expect([mail?.status, mail?.last_error]).toEqual(['CANCELLED', 'ANONYMIZED']);
    expect(fake.sent).toEqual([]);
    expect(emails).toEqual([]);
  });

  it('anonimizado durante a chamada à Meta: SENT sem regravar to_lookup e to_last4 (§5.6)', async () => {
    setup();
    const { tenantId, reservationId, guestId } = await confirmedReservation();
    // A linha já está SENDING e a Meta está sendo chamada (fora de transação) quando o hotel
    // anonimiza o hóspede; a anonimização termina antes de o envio voltar.
    const racing: WhatsAppClient = {
      async sendTemplate(input: SendTemplateInput) {
        const during = await owner.query<{ status: string }>(
          `select status::text from message_log where reservation_id = $1 and channel = 'WHATSAPP'`,
          [reservationId],
        );
        expect(during.rows[0]?.status).toBe('SENDING');
        await withTenant(tenantId, (tx) =>
          anonymizeGuestsCore(tx, tenantId, [guestId], {
            actorUserId: null,
            reason: 'MANUAL',
            now: NOW,
          }),
        );
        return fake.sendTemplate(input);
      },
      sendText: (input) => fake.sendText(input),
    };

    await runMessagesSend({ ...deps(), whatsapp: racing }, only(tenantId));

    const { WHATSAPP } = await rowsOf(reservationId);
    expect(WHATSAPP.status).toBe('SENT');
    expect(WHATSAPP.provider_message_id).toBe('wamid.FAKE-1');
    expect(WHATSAPP.to_lookup).toBeNull();
    expect(WHATSAPP.to_last4).toBeNull();
    const guest = await owner.query<{ anonymized_at: Date | null }>(
      'select anonymized_at from guest where id = $1',
      [guestId],
    );
    expect(guest.rows[0]?.anonymized_at).not.toBeNull();
  });

  it('stale_at no passado: CANCELLED STALE sem enviar', async () => {
    setup();
    const { tenantId, reservationId } = await confirmedReservation();
    await owner.query('update message_log set stale_at = $2 where reservation_id = $1', [
      reservationId,
      new Date(NOW.getTime() - 1000),
    ]);

    const result = await runMessagesSend(deps(), only(tenantId));

    const { WHATSAPP, EMAIL: mail } = await rowsOf(reservationId);
    expect([WHATSAPP.status, WHATSAPP.last_error]).toEqual(['CANCELLED', 'STALE']);
    expect([mail?.status, mail?.last_error]).toEqual(['CANCELLED', 'STALE']);
    expect(fake.sent).toEqual([]);
    expect(emails).toEqual([]);
    expect(result).toEqual({ sent: 0, failed: 0, cancelled: 2 });
  });

  it('hotel suspenso: WhatsApp CANCELLED SUSPENDED e o e-mail sai (Idempotency-Key = id)', async () => {
    setup();
    const { tenantId, reservationId } = await confirmedReservation();
    await owner.query(`update tenant set status = 'SUSPENDED' where id = $1`, [tenantId]);
    sentEmails.length = 0;

    // Sem `email` injetado: o remetente padrão (console nos testes).
    await runMessagesSend({ now: () => NOW, whatsapp: fake }, only(tenantId));

    const { WHATSAPP, EMAIL: mail } = await rowsOf(reservationId);
    expect([WHATSAPP.status, WHATSAPP.last_error]).toEqual(['CANCELLED', 'SUSPENDED']);
    expect(fake.sent).toEqual([]);
    expect(mail?.status).toBe('SENT');
    const mine = sentEmails.filter((m) => m.to === EMAIL);
    expect(mine).toHaveLength(1);
    expect(mine[0]!.idempotencyKey).toBe(mail?.id);
  });

  it('SENDING há 11 min (worker caiu no meio) volta à fila e sai nesta passada', async () => {
    setup();
    const { tenantId, reservationId } = await confirmedReservation();
    const { WHATSAPP: before, EMAIL: mailBefore } = await rowsOf(reservationId);
    await owner.query(
      `update message_log set status = 'SENDING', attempts = 1, next_attempt_at = $2 where id = $1`,
      [before.id, new Date(NOW.getTime() - 11 * 60_000)],
    );
    // A de 5 min ainda pode estar em envio por outro processo: fica como está.
    await owner.query(
      `update message_log set status = 'SENDING', attempts = 1, next_attempt_at = $2 where id = $1`,
      [mailBefore!.id, new Date(NOW.getTime() - 5 * 60_000)],
    );

    await runMessagesSend(deps(), only(tenantId));

    const { WHATSAPP, EMAIL: mail } = await rowsOf(reservationId);
    expect(WHATSAPP.status).toBe('SENT');
    expect(WHATSAPP.attempts).toBe(2);
    expect(fake.sent).toHaveLength(1);
    expect(mail?.status).toBe('SENDING');
    expect(emails).toEqual([]);
  });
});

describe('messages.send: falhas da Meta', () => {
  it('UNAVAILABLE: volta à fila em 60 s com attempts 1 e sai na próxima passada', async () => {
    setup();
    const { tenantId, reservationId } = await confirmedReservation({ email: '' });
    fake.failNext('UNAVAILABLE');

    const result = await runMessagesSend(deps(), only(tenantId));

    const { WHATSAPP } = await rowsOf(reservationId);
    expect(WHATSAPP.status).toBe('QUEUED');
    expect(WHATSAPP.attempts).toBe(1);
    expect(WHATSAPP.next_attempt_at.toISOString()).toBe(
      new Date(NOW.getTime() + 60_000).toISOString(),
    );
    expect(WHATSAPP.last_error).toBe('WA_UNAVAILABLE');
    expect(result).toEqual({ sent: 0, failed: 0, cancelled: 0 });

    // Antes do prazo, nada; depois, sai.
    await runMessagesSend(deps(new Date(NOW.getTime() + 30_000)), only(tenantId));
    expect(fake.sent).toHaveLength(0);
    await runMessagesSend(deps(new Date(NOW.getTime() + 61_000)), only(tenantId));
    const after = await rowsOf(reservationId);
    expect(after.WHATSAPP.status).toBe('SENT');
    expect(after.WHATSAPP.attempts).toBe(2);
    expect(after.WHATSAPP.last_error).toBeNull();
  });

  it('esgotou as tentativas: FAILED', async () => {
    setup();
    const { tenantId, reservationId } = await confirmedReservation({ email: '' });
    const { WHATSAPP: before } = await rowsOf(reservationId);
    await owner.query('update message_log set attempts = 5 where id = $1', [before.id]);
    fake.failNext('RATE_LIMITED', 130429);

    const result = await runMessagesSend(deps(), only(tenantId));

    const { WHATSAPP } = await rowsOf(reservationId);
    expect([WHATSAPP.status, WHATSAPP.last_error, WHATSAPP.attempts]).toEqual([
      'FAILED',
      'WA_130429',
      6,
    ]);
    expect(result).toEqual({ sent: 0, failed: 1, cancelled: 0 });
  });

  it('RECIPIENT 131026: FAILED com WA_131026 e audit message.failed sem telefone', async () => {
    setup();
    const { tenantId, reservationId } = await confirmedReservation({ email: '' });
    fake.failNext('RECIPIENT', 131026);

    const result = await runMessagesSend(deps(), only(tenantId));

    const { WHATSAPP } = await rowsOf(reservationId);
    expect(WHATSAPP.status).toBe('FAILED');
    expect(WHATSAPP.last_error).toBe('WA_131026');
    expect(WHATSAPP.meta_code).toBe('131026');
    expect(WHATSAPP.failed_at?.toISOString()).toBe(NOW.toISOString());
    expect(result).toEqual({ sent: 0, failed: 1, cancelled: 0 });

    const audits = await owner.query<{ actor_user_id: string | null; metadata: unknown }>(
      `select actor_user_id, metadata from audit_log
        where tenant_id = $1 and action = 'message.failed'`,
      [tenantId],
    );
    expect(audits.rows).toEqual([
      { actor_user_id: null, metadata: { messageId: WHATSAPP.id, code: 'WA_131026' } },
    ]);
    expect(JSON.stringify(audits.rows)).not.toContain(WA_ID.slice(-8));
  });

  it('TEMPLATE: FAILED na primeira, sem nova tentativa', async () => {
    setup();
    const { tenantId, reservationId } = await confirmedReservation({ email: '' });
    fake.failNext('TEMPLATE', 132001);

    await runMessagesSend(deps(), only(tenantId));

    const { WHATSAPP } = await rowsOf(reservationId);
    expect([WHATSAPP.status, WHATSAPP.last_error]).toEqual(['FAILED', 'WA_132001']);
    expect(fake.sent).toEqual([]);

    // Sentry: um alerta, só com o código.
    const calls = sentryCalls();
    expect(calls.map((c) => c.message)).toEqual(['WA_TEMPLATE']);
    expect(calls[0]!.dump).not.toContain(WA_ID.slice(-8));
    expect(calls[0]!.dump).not.toContain('Carlos');
    expect(calls[0]!.dump).not.toContain(WHATSAPP.id);

    const audits = await owner.query<{ actor_user_id: string | null; metadata: unknown }>(
      `select actor_user_id, metadata from audit_log
        where tenant_id = $1 and action = 'message.failed'`,
      [tenantId],
    );
    expect(audits.rows).toEqual([
      { actor_user_id: null, metadata: { messageId: WHATSAPP.id, code: 'WA_132001' } },
    ]);
  });

  it('UNAUTHORIZED: bloqueia só o WhatsApp na passada; os e-mails de todos os hotéis saem', async () => {
    setup();
    const first = await confirmedReservation();
    const second = await confirmedReservation();
    fake.failNext('UNAUTHORIZED', 190);

    const result = await runMessagesSend(deps(), only(first.tenantId, second.tenantId));

    const a = await rowsOf(first.reservationId);
    expect(a.WHATSAPP.status).toBe('QUEUED');
    // O token da plataforma venceu: não é culpa da linha, a tentativa não conta.
    expect(a.WHATSAPP.attempts).toBe(0);
    expect(a.WHATSAPP.last_error).toBe('WA_190');
    // O e-mail é canal paralelo (§5.5.4): sai mesmo com o WhatsApp parado.
    expect(a.EMAIL?.status).toBe('SENT');

    const b = await rowsOf(second.reservationId);
    // O WhatsApp do segundo hotel nem chega à Meta: volta à fila como estava.
    expect([b.WHATSAPP.status, b.WHATSAPP.attempts, b.WHATSAPP.last_error]).toEqual([
      'QUEUED',
      0,
      null,
    ]);
    // Fica vencida (o instante da reivindicação): sai na próxima passada.
    expect(b.WHATSAPP.next_attempt_at.toISOString()).toBe(NOW.toISOString());
    expect(b.EMAIL?.status).toBe('SENT');

    expect(fake.sent).toEqual([]);
    expect(emails).toHaveLength(2);
    expect(result).toEqual({ sent: 2, failed: 0, cancelled: 0 });
    // Um alerta por passada, só com o código.
    expect(sentryCalls().map((c) => c.message)).toEqual(['WA_UNAUTHORIZED']);

    // Token renovado: a próxima passada envia os dois WhatsApp.
    await runMessagesSend(deps(), only(first.tenantId, second.tenantId));
    expect(fake.sent.map((m) => m.to)).toEqual([WA_ID, WA_ID]);
    expect((await rowsOf(first.reservationId)).WHATSAPP.attempts).toBe(1);
  });

  it('reserva cancelada com a linha fora da fila: a passada seguinte cancela em vez de enviar', async () => {
    setup();
    const { tenantId, reservationId } = await confirmedReservation({ email: '' });
    // A linha estava SENDING quando a reserva foi cancelada (`cancelQueuedMessages` só pega
    // QUEUED) e a Meta falhou: ela volta à fila para nova tentativa.
    fake.failNext('UNAVAILABLE');
    await runMessagesSend(deps(), only(tenantId));
    expect((await rowsOf(reservationId)).WHATSAPP.status).toBe('QUEUED');
    await owner.query(`update reservation set status = 'CANCELLED' where id = $1`, [reservationId]);

    const result = await runMessagesSend(deps(new Date(NOW.getTime() + 61_000)), only(tenantId));

    const { WHATSAPP } = await rowsOf(reservationId);
    expect([WHATSAPP.status, WHATSAPP.last_error]).toEqual(['CANCELLED', 'RESERVATION_CANCELLED']);
    expect(fake.sent).toEqual([]);
    expect(result).toEqual({ sent: 0, failed: 0, cancelled: 1 });
  });

  it('sem a chave no worker: WhatsApp e e-mail voltam à fila (não cancela como NO_PHONE)', async () => {
    setup();
    const { tenantId, reservationId } = await confirmedReservation();
    delete process.env.PAYMENTS_ENCRYPTION_KEY;

    const result = await runMessagesSend(deps(), only(tenantId));

    const { WHATSAPP, EMAIL: mail } = await rowsOf(reservationId);
    expect([WHATSAPP.status, WHATSAPP.last_error, WHATSAPP.attempts]).toEqual([
      'QUEUED',
      'PARAMS_UNREADABLE',
      1,
    ]);
    expect([mail?.status, mail?.last_error]).toEqual(['QUEUED', 'PARAMS_UNREADABLE']);
    expect(fake.sent).toEqual([]);
    expect(emails).toEqual([]);
    expect(result).toEqual({ sent: 0, failed: 0, cancelled: 0 });
  });
});
