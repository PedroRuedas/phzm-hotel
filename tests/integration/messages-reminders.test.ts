import { createHash, randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ZodError } from 'zod';

import { createRoomType } from '@/modules/inventory/inventory';
import { createDeskReservation } from '@/modules/reservations/desk';
import { getMessageSettingsScreen, updateMessageSettings } from '@/modules/settings/settings';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { FakeWhatsApp } from '@/modules/whatsapp/api/fake-client';
import { setWhatsAppClientForTests } from '@/modules/whatsapp/api/get-client';
import { db } from '@/server/db/client';
import type { OwnerQuery } from '@/server/db/owner';
import { openBound } from '@/server/security/secrets';
import { runMessagesReminders } from '@/worker/jobs/messages-reminders';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner, deleteTenantAsOwner } from '../setup/factories';

const KEY = randomBytes(32).toString('base64');
process.env.PAYMENTS_ENCRYPTION_KEY = KEY;

const PASSWORD = 'senha-super-segura';
/** Quando a reserva nasce confirmada. */
const BOOKED_AT = new Date('2034-02-01T15:00:00.000Z');
const CHECK_IN = '2034-02-10';
/** Dois dias antes da entrada (o padrão), no fuso de São Paulo (UTC−3, sem horário de verão). */
const AT_0900 = new Date('2034-02-08T12:00:00.000Z');
const AT_1005 = new Date('2034-02-08T13:05:00.000Z');
const AT_1105 = new Date('2034-02-08T14:05:00.000Z');
/** Dia seguinte à saída (12/02), às 10:05 do hotel. */
const DAY_AFTER_CHECKOUT = new Date('2034-02-13T13:05:00.000Z');
const PHONE = '+5511987654321';
const EMAIL = 'carlos.pereira@example.com';
const HOTEL_WHATSAPP = '+5511999990000';
const REVIEW_URL = 'https://g.page/r/pousada-exemplo/review';

let owner: pg.Client;
let tenants: string[] = [];

/** Só os hotéis do teste (o job percorre o banco inteiro). */
function only(...tenantIds: string[]): OwnerQuery {
  return {
    async query<R extends Record<string, unknown>>() {
      return { rows: tenantIds.map((id) => ({ id })) as unknown as R[] };
    },
  };
}

interface Booked {
  tenantId: string;
  reservationId: string;
  slug: string;
  headers: Headers;
}

/**
 * Hotel com WhatsApp de contato e instruções de chegada, e uma reserva de balcão confirmada para
 * 10/02 com autorização de WhatsApp, telefone e e-mail (a ficha fica incompleta: sem CPF etc.).
 */
async function booked(): Promise<Booked> {
  const suffix = `lemb-${randomUUID().slice(0, 8)}`;
  const email = `${suffix}@example.com`;
  const slug = `hotel-${suffix}`;
  const reg = await registerHotel({
    acceptTerms: true,
    ownerName: 'Maria Souza',
    email,
    password: PASSWORD,
    hotelName: `Pousada ${suffix}`,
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
    `insert into tenant_settings (tenant_id, whatsapp_contact, arrival_instructions, updated_at)
     values ($1, $2, $3, now())`,
    [reg.tenantId, HOTEL_WHATSAPP, 'A portaria abre 24 horas.'],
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
      guest: { name: 'Carlos Pereira da Silva', phone: PHONE, email: EMAIL },
      stays: [
        {
          roomId,
          ratePlanId: rows[0]!.id,
          checkIn: CHECK_IN,
          checkOut: '2034-02-12',
          adults: 1,
        },
      ],
      awaitDeposit: false,
      whatsappOptIn: true,
    },
    { now: () => BOOKED_AT },
  );
  return { tenantId: reg.tenantId, reservationId, slug, headers };
}

interface Row {
  id: string;
  channel: string;
  template: string;
  status: string;
  idempotency_key: string;
  params_enc: string;
  stale_at: Date;
}

/** As linhas do job (a confirmação da reserva também está na fila e fica de fora). */
async function jobRows(reservationId: string): Promise<Row[]> {
  const { rows } = await owner.query<Row>(
    `select id, channel::text, template, status::text, idempotency_key, params_enc, stale_at
       from message_log
      where reservation_id = $1 and template not like 'reserva_confirmada%'
      order by channel`,
    [reservationId],
  );
  return rows;
}

function paramsOf(tenantId: string, row: Row): Record<string, string> {
  return JSON.parse(openBound(row.params_enc, 'messages', `${tenantId}:${row.id}`)) as Record<
    string,
    string
  >;
}

async function preCheckinOf(
  reservationId: string,
): Promise<{ token_hash: string; issued_at: Date } | null> {
  const { rows } = await owner.query<{ token_hash: string; issued_at: Date }>(
    'select token_hash, issued_at from pre_checkin where reservation_id = $1',
    [reservationId],
  );
  return rows[0] ?? null;
}

/** Link de pré-check-in já existente, emitido em `issuedAt` (e enviado, se `submitted`). */
async function insertPreCheckin(
  b: Booked,
  opts: { issuedAt: Date; submitted?: boolean },
): Promise<string> {
  const tokenHash = createHash('sha256').update(randomUUID()).digest('hex');
  await owner.query(
    `insert into pre_checkin (id, tenant_id, reservation_id, token_hash, expires_at, issued_at,
                              submitted_at)
     values (gen_random_uuid(), $1, $2, $3, '2034-02-14T03:00:00Z', $4, $5)`,
    [b.tenantId, b.reservationId, tokenHash, opts.issuedAt, opts.submitted ? opts.issuedAt : null],
  );
  return tokenHash;
}

let fake: FakeWhatsApp;

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterEach(async () => {
  setWhatsAppClientForTests(null);
  process.env.PAYMENTS_ENCRYPTION_KEY = KEY;
  for (const id of tenants) await deleteTenantAsOwner(owner, id);
  tenants = [];
});

afterAll(async () => {
  await owner.end();
  await db.$disconnect();
});

/** WhatsApp ligado já na reserva e no job (senão não há linha de WhatsApp). */
function setup(): void {
  fake = new FakeWhatsApp();
  setWhatsAppClientForTests(fake);
}

const deps = (now: Date) => ({ now: () => now, whatsapp: fake });

describe('messages.reminders: lembrete de chegada', () => {
  it('às 09:00 do hotel não enfileira nada', async () => {
    setup();
    const b = await booked();
    await insertPreCheckin(b, { issuedAt: BOOKED_AT, submitted: true });

    expect(await runMessagesReminders(deps(AT_0900), only(b.tenantId))).toEqual({ queued: 0 });
    expect(await jobRows(b.reservationId)).toEqual([]);
  });

  it('às 10:05, ficha já enviada: um lembrete_checkin por canal, com hora e instruções', async () => {
    setup();
    const b = await booked();
    await insertPreCheckin(b, { issuedAt: BOOKED_AT, submitted: true });

    expect(await runMessagesReminders(deps(AT_1005), only(b.tenantId))).toEqual({ queued: 2 });

    const rows = await jobRows(b.reservationId);
    expect(rows.map((r) => [r.channel, r.template, r.status, r.idempotency_key])).toEqual([
      ['EMAIL', 'lembrete_checkin', 'QUEUED', `lembrete:${b.reservationId}:${CHECK_IN}:EMAIL`],
      [
        'WHATSAPP',
        'lembrete_checkin',
        'QUEUED',
        `lembrete:${b.reservationId}:${CHECK_IN}:WHATSAPP`,
      ],
    ]);
    // Velho a partir da meia-noite da entrada, no fuso do hotel.
    expect(rows[0]!.stale_at.toISOString()).toBe('2034-02-10T03:00:00.000Z');
    expect(paramsOf(b.tenantId, rows[1]!)).toMatchObject({
      nome: 'Carlos',
      entrada: '10/02/2034',
      hora: '14:00',
      instrucoes: 'A portaria abre 24 horas.',
      botao: HOTEL_WHATSAPP,
    });
    // Nada chama a Meta: quem envia é o `messages.send`.
    expect(fake.sent).toEqual([]);
  });

  it('ficha incompleta sem link: pre_checkin com link novo; a segunda passada não duplica nem gira', async () => {
    setup();
    const b = await booked();
    expect(await preCheckinOf(b.reservationId)).toBeNull();

    expect(await runMessagesReminders(deps(AT_1005), only(b.tenantId))).toEqual({ queued: 2 });

    const rows = await jobRows(b.reservationId);
    expect(rows.map((r) => [r.channel, r.template])).toEqual([
      ['EMAIL', 'pre_checkin'],
      ['WHATSAPP', 'pre_checkin'],
    ]);
    const link = await preCheckinOf(b.reservationId);
    expect(link?.issued_at.toISOString()).toBe(AT_1005.toISOString());
    // O botão leva o token do link novo (o banco só tem o hash).
    const token = paramsOf(b.tenantId, rows[1]!).botao!;
    expect(createHash('sha256').update(token).digest('hex')).toBe(link?.token_hash);

    // Uma hora depois, o mesmo dia: nada novo e o link continua o mesmo.
    expect(await runMessagesReminders(deps(AT_1105), only(b.tenantId))).toEqual({ queued: 0 });
    expect(await jobRows(b.reservationId)).toHaveLength(2);
    const again = await preCheckinOf(b.reservationId);
    expect(again?.token_hash).toBe(link?.token_hash);
    expect(again?.issued_at.toISOString()).toBe(AT_1005.toISOString());
  });

  it('ficha incompleta com link emitido há 24 h: lembrete_checkin, sem girar o link', async () => {
    setup();
    const b = await booked();
    const issuedAt = new Date(AT_1005.getTime() - 24 * 3_600_000);
    const tokenHash = await insertPreCheckin(b, { issuedAt });

    expect(await runMessagesReminders(deps(AT_1005), only(b.tenantId))).toEqual({ queued: 2 });

    const rows = await jobRows(b.reservationId);
    expect(rows.map((r) => r.template)).toEqual(['lembrete_checkin', 'lembrete_checkin']);
    const link = await preCheckinOf(b.reservationId);
    expect(link?.token_hash).toBe(tokenHash);
    expect(link?.issued_at.toISOString()).toBe(issuedAt.toISOString());
  });

  it('lembrete desligado: nada', async () => {
    setup();
    const b = await booked();
    await owner.query('update tenant_settings set reminder_enabled = false where tenant_id = $1', [
      b.tenantId,
    ]);

    expect(await runMessagesReminders(deps(AT_1005), only(b.tenantId))).toEqual({ queued: 0 });
    expect(await jobRows(b.reservationId)).toEqual([]);
    expect(await preCheckinOf(b.reservationId)).toBeNull();
  });

  it('hotel suspenso: nada (nem o e-mail, nem link novo)', async () => {
    setup();
    const b = await booked();
    await owner.query(`update tenant set status = 'SUSPENDED' where id = $1`, [b.tenantId]);

    expect(await runMessagesReminders(deps(AT_1005), only(b.tenantId))).toEqual({ queued: 0 });
    expect(await jobRows(b.reservationId)).toEqual([]);
    expect(await preCheckinOf(b.reservationId)).toBeNull();
  });
});

describe('messages.reminders: avaliação pós-estadia', () => {
  it('saída ontem: só com a avaliação ligada, e só pelo WhatsApp', async () => {
    setup();
    const b = await booked();
    await owner.query(`update reservation set status = 'CHECKED_OUT' where id = $1`, [
      b.reservationId,
    ]);

    // Desligada (o padrão): nada.
    expect(await runMessagesReminders(deps(DAY_AFTER_CHECKOUT), only(b.tenantId))).toEqual({
      queued: 0,
    });

    await owner.query(
      `update tenant_settings set review_enabled = true, review_url = $2 where tenant_id = $1`,
      [b.tenantId, REVIEW_URL],
    );
    expect(await runMessagesReminders(deps(DAY_AFTER_CHECKOUT), only(b.tenantId))).toEqual({
      queued: 1,
    });

    const rows = await jobRows(b.reservationId);
    expect(rows.map((r) => [r.channel, r.template, r.idempotency_key])).toEqual([
      ['WHATSAPP', 'pos_estadia_avaliacao', `pos_estadia_avaliacao:${b.reservationId}:WHATSAPP`],
    ]);
    expect(paramsOf(b.tenantId, rows[0]!)).toMatchObject({ nome: 'Carlos', botao: b.slug });

    // De novo no mesmo dia: não duplica.
    expect(await runMessagesReminders(deps(DAY_AFTER_CHECKOUT), only(b.tenantId))).toEqual({
      queued: 0,
    });
  });
});

describe('Configurações → Mensagens', () => {
  it('padrões, gravação e regras (sem quebra de linha; avaliação ligada exige link https)', async () => {
    setup();
    const b = await booked();
    await owner.query('delete from tenant_settings where tenant_id = $1', [b.tenantId]);

    expect((await getMessageSettingsScreen(b.headers, b.slug)).settings).toEqual({
      reminderEnabled: true,
      reminderDaysBefore: 2,
      arrivalInstructions: null,
      reviewEnabled: false,
      reviewUrl: null,
    });

    await expect(
      updateMessageSettings(b.headers, b.slug, {
        arrivalInstructions: 'Portaria 24 h.\nBem-vindo',
      }),
    ).rejects.toBeInstanceOf(ZodError);
    await expect(
      updateMessageSettings(b.headers, b.slug, { reminderDaysBefore: 8 }),
    ).rejects.toBeInstanceOf(ZodError);
    await expect(
      updateMessageSettings(b.headers, b.slug, { reviewEnabled: true }),
    ).rejects.toBeInstanceOf(ZodError);
    await expect(
      updateMessageSettings(b.headers, b.slug, {
        reviewEnabled: true,
        reviewUrl: 'http://g.page/r/x',
      }),
    ).rejects.toBeInstanceOf(ZodError);

    await updateMessageSettings(b.headers, b.slug, {
      reminderDaysBefore: 3,
      arrivalInstructions: '  Portaria 24 h.  ',
      reviewEnabled: true,
      reviewUrl: REVIEW_URL,
    });
    expect((await getMessageSettingsScreen(b.headers, b.slug)).settings).toEqual({
      reminderEnabled: true,
      reminderDaysBefore: 3,
      arrivalInstructions: 'Portaria 24 h.',
      reviewEnabled: true,
      reviewUrl: REVIEW_URL,
    });
    const { rows } = await owner.query<{ metadata: { fields: string[] } }>(
      `select metadata from audit_log
        where tenant_id = $1 and action = 'settings.updated' order by created_at desc limit 1`,
      [b.tenantId],
    );
    expect(rows[0]?.metadata.fields.sort()).toEqual([
      'arrivalInstructions',
      'reminderDaysBefore',
      'reviewEnabled',
      'reviewUrl',
    ]);
  });
});
