import { createHash, randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

let requestHeaders = new Headers();
vi.mock('next/headers', () => ({ headers: async () => requestHeaders }));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));

import {
  sendPaymentLinkMessageAction,
  sendPrecheckinMessageAction,
} from '@/app/(app)/[tenantSlug]/reservas/[code]/actions';
import { startOfDayIn, type LocalDate } from '@/lib/dates';
import { createRoomType } from '@/modules/inventory/inventory';
import { enqueueGuestMessage } from '@/modules/messages/enqueue';
import { manualMessageChannels } from '@/modules/messages/manual';
import { cancelReservation } from '@/modules/reservations/change';
import { applyDepositApproved, confirmDeposit } from '@/modules/reservations/deposit';
import { createDeskReservation } from '@/modules/reservations/desk';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { FakeWhatsApp } from '@/modules/whatsapp/api/fake-client';
import { setWhatsAppClientForTests } from '@/modules/whatsapp/api/get-client';
import { db } from '@/server/db/client';
import { withTenant } from '@/server/db/tenant';
import { lookupHash, openBound } from '@/server/security/secrets';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner, deleteTenantAsOwner } from '../setup/factories';

const KEY = randomBytes(32).toString('base64');
process.env.PAYMENTS_ENCRYPTION_KEY = KEY;

const PASSWORD = 'senha-super-segura';
/** Antes da chegada (2034-02-10); a saída é 2034-02-12. */
const NOW = new Date('2034-02-01T15:00:00.000Z');
const PHONE = '+5511987654321';
const WA_ID = '5511987654321';
const EMAIL = 'carlos.pereira@example.com';
const HOTEL_WA = '+5511999990000';
let owner: pg.Client;
const tenants: string[] = [];

interface Hotel {
  tenantId: string;
  slug: string;
  name: string;
  headers: Headers;
  roomTypeId: string;
  ratePlanId: string;
}

/** Hotel com um tipo de quarto; `whatsappContact` do hotel opcional. */
async function hotel(tag: string, whatsappContact: string | null = HOTEL_WA): Promise<Hotel> {
  const suffix = `msg-${tag}-${randomUUID().slice(0, 6)}`;
  const email = `${suffix}@example.com`;
  const slug = `hotel-${suffix}`;
  const name = `Hotel ${suffix}`;
  const reg = await registerHotel({
    acceptTerms: true,
    ownerName: 'Maria Souza',
    email,
    password: PASSWORD,
    hotelName: name,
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
  if (whatsappContact) {
    await owner.query(
      `insert into tenant_settings (tenant_id, whatsapp_contact, updated_at) values ($1, $2, now())`,
      [reg.tenantId, whatsappContact],
    );
  }
  const { rows } = await owner.query<{ id: string }>(
    'select id from rate_plan where room_type_id = $1',
    [type.id],
  );
  return {
    tenantId: reg.tenantId,
    slug,
    name,
    headers,
    roomTypeId: type.id,
    ratePlanId: rows[0]!.id,
  };
}

async function deskReservation(
  h: Hotel,
  opts: { awaitDeposit?: boolean; whatsappOptIn?: boolean; phone?: string; email?: string } = {},
) {
  const roomId = (await createRoomAsOwner(owner, h.tenantId, h.roomTypeId)).id;
  return createDeskReservation(
    h.headers,
    h.slug,
    {
      guest: {
        name: 'Carlos Pereira da Silva',
        ...(opts.phone !== undefined ? { phone: opts.phone } : { phone: PHONE }),
        ...(opts.email !== undefined ? { email: opts.email } : { email: EMAIL }),
      },
      stays: [
        {
          roomId,
          ratePlanId: h.ratePlanId,
          checkIn: '2034-02-10',
          checkOut: '2034-02-12',
          adults: 1,
        },
      ],
      awaitDeposit: opts.awaitDeposit ?? false,
      whatsappOptIn: opts.whatsappOptIn ?? true,
    },
    { now: () => NOW },
  );
}

interface MessageRow {
  id: string;
  tenant_id: string;
  reservation_id: string | null;
  guest_id: string | null;
  channel: 'WHATSAPP' | 'EMAIL';
  template: string;
  status: string;
  idempotency_key: string;
  params_enc: string | null;
  to_lookup: string | null;
  to_last4: string | null;
  sender_id: string | null;
  attempts: number;
  next_attempt_at: Date;
  stale_at: Date | null;
  queued_by_user_id: string | null;
}

async function messagesOf(reservationId: string): Promise<MessageRow[]> {
  const { rows } = await owner.query<MessageRow>(
    `select id, tenant_id, reservation_id, guest_id, channel::text, template, status::text,
            idempotency_key, params_enc, to_lookup, to_last4, sender_id, attempts,
            next_attempt_at, stale_at, queued_by_user_id
       from message_log where reservation_id = $1 order by idempotency_key`,
    [reservationId],
  );
  return rows;
}

async function guestOf(reservationId: string): Promise<string> {
  const { rows } = await owner.query<{ guest_id: string }>(
    'select guest_id from reservation where id = $1',
    [reservationId],
  );
  return rows[0]!.guest_id;
}

function paramsOf(row: MessageRow): Record<string, string> {
  return JSON.parse(openBound(row.params_enc!, 'messages', `${row.tenant_id}:${row.id}`)) as Record<
    string,
    string
  >;
}

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterEach(() => {
  setWhatsAppClientForTests(null);
  process.env.PAYMENTS_ENCRYPTION_KEY = KEY;
});

afterAll(async () => {
  for (const id of tenants) await deleteTenantAsOwner(owner, id);
  await owner.query('delete from whatsapp_suppression where to_lookup = $1', [lookupHash(WA_ID)]);
  await owner.end();
  await db.$disconnect();
});

describe('confirmação do sinal enfileira reserva_confirmada', () => {
  it('hóspede com autorização e e-mail: uma linha QUEUED por canal, sem repetir', async () => {
    setWhatsAppClientForTests(new FakeWhatsApp());
    const h = await hotel('dep');
    const { reservationId, code } = await deskReservation(h, { awaitDeposit: true });
    // Nasceu PENDING: nada na fila ainda.
    expect(await messagesOf(reservationId)).toHaveLength(0);

    await confirmDeposit(h.headers, h.slug, { reservationId, method: 'CASH' }, { now: () => NOW });
    const rows = await messagesOf(reservationId);
    expect(rows.map((r) => r.idempotency_key).sort()).toEqual([
      `reserva_confirmada:${reservationId}:EMAIL`,
      `reserva_confirmada:${reservationId}:WHATSAPP`,
    ]);
    const guestId = await guestOf(reservationId);
    for (const row of rows) {
      expect(row.status).toBe('QUEUED');
      expect(row.template).toBe('reserva_confirmada');
      expect(row.guest_id).toBe(guestId);
      expect(row.attempts).toBe(0);
      expect(row.next_attempt_at.toISOString()).toBe(NOW.toISOString());
      expect(row.stale_at?.toISOString()).toBe(
        new Date(NOW.getTime() + 48 * 3_600_000).toISOString(),
      );
      expect(row.queued_by_user_id).toBeNull();
      // Cifrado e preso à linha: nada do hóspede em claro.
      expect(row.params_enc?.startsWith('v1.')).toBe(true);
      expect(row.params_enc).not.toContain('Carlos');
      expect(paramsOf(row)).toEqual({
        nome: 'Carlos',
        codigo: code,
        hotel: h.name,
        entrada: '10/02/2034',
        saida: '12/02/2034',
        botao: HOTEL_WA,
      });
    }
    const wa = rows.find((r) => r.channel === 'WHATSAPP')!;
    expect(wa.to_lookup).toBe(lookupHash(WA_ID));
    expect(wa.to_last4).toBe('4321');
    expect(wa.sender_id).toBe('FAKE');
    const mail = rows.find((r) => r.channel === 'EMAIL')!;
    expect(mail.to_lookup).toBeNull();
    expect(mail.sender_id).toBeNull();

    // O mesmo evento de novo (Pix do MP chegando depois, por exemplo): continua duas linhas.
    await withTenant(h.tenantId, (tx) =>
      applyDepositApproved(
        tx,
        h.tenantId,
        { id: reservationId, code, status: 'PENDING' },
        { kind: 'new', method: 'CASH', amount: 0, confirmedByUserId: null },
        null,
        { now: () => NOW },
      ),
    );
    const again = await messagesOf(reservationId);
    expect(again).toHaveLength(2);
    expect(again.map((r) => r.id).sort()).toEqual(rows.map((r) => r.id).sort());
  });

  it('hotel suspenso: só o e-mail (o WhatsApp custa por mensagem)', async () => {
    setWhatsAppClientForTests(new FakeWhatsApp());
    const h = await hotel('susp');
    const { reservationId, code } = await deskReservation(h, { awaitDeposit: true });
    await owner.query(`update tenant set status = 'SUSPENDED' where id = $1`, [h.tenantId]);
    await withTenant(h.tenantId, (tx) =>
      applyDepositApproved(
        tx,
        h.tenantId,
        { id: reservationId, code, status: 'PENDING' },
        { kind: 'new', method: 'CASH', amount: 0, confirmedByUserId: null },
        null,
        { now: () => NOW },
      ),
    );
    const rows = await messagesOf(reservationId);
    expect(rows.map((r) => r.channel)).toEqual(['EMAIL']);
  });
});

describe('reserva de balcão que nasce CONFIRMED', () => {
  it('com a caixa de autorização, telefone e e-mail: WHATSAPP e EMAIL na fila', async () => {
    setWhatsAppClientForTests(new FakeWhatsApp());
    const h = await hotel('desk');
    const { reservationId } = await deskReservation(h);
    const rows = await messagesOf(reservationId);
    expect(rows.map((r) => [r.channel, r.status, r.template])).toEqual([
      ['EMAIL', 'QUEUED', 'reserva_confirmada'],
      ['WHATSAPP', 'QUEUED', 'reserva_confirmada'],
    ]);
  });

  it('hotel sem whatsappContact: variante reserva_confirmada_sem_contato, sem botão', async () => {
    setWhatsAppClientForTests(new FakeWhatsApp());
    const h = await hotel('semcontato', null);
    const { reservationId } = await deskReservation(h);
    const rows = await messagesOf(reservationId);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.template).toBe('reserva_confirmada_sem_contato');
      expect(paramsOf(row)).not.toHaveProperty('botao');
    }
  });

  it('sem autorização, sem WhatsApp configurado ou número suprimido: só o e-mail', async () => {
    setWhatsAppClientForTests(new FakeWhatsApp());
    const h = await hotel('elig');
    const noOptIn = await deskReservation(h, { whatsappOptIn: false });
    expect((await messagesOf(noOptIn.reservationId)).map((r) => r.channel)).toEqual(['EMAIL']);

    setWhatsAppClientForTests(null);
    const notConfigured = await deskReservation(h);
    expect((await messagesOf(notConfigured.reservationId)).map((r) => r.channel)).toEqual([
      'EMAIL',
    ]);

    setWhatsAppClientForTests(new FakeWhatsApp());
    await owner.query(
      'insert into whatsapp_suppression (to_lookup) values ($1) on conflict do nothing',
      [lookupHash(WA_ID)],
    );
    const suppressed = await deskReservation(h);
    expect((await messagesOf(suppressed.reservationId)).map((r) => r.channel)).toEqual(['EMAIL']);
    await owner.query('delete from whatsapp_suppression where to_lookup = $1', [lookupHash(WA_ID)]);

    // Sem telefone nem e-mail: nada na fila, e a reserva nasce do mesmo jeito.
    const nobody = await deskReservation(h, { phone: '', email: '' });
    expect(await messagesOf(nobody.reservationId)).toHaveLength(0);
  });

  it('sem PAYMENTS_ENCRYPTION_KEY: a reserva nasce e nada vai para a fila', async () => {
    const h = await hotel('nokey');
    delete process.env.PAYMENTS_ENCRYPTION_KEY;
    const { reservationId } = await deskReservation(h, { whatsappOptIn: false });
    process.env.PAYMENTS_ENCRYPTION_KEY = KEY;
    expect(await messagesOf(reservationId)).toHaveLength(0);
    const { rows } = await owner.query('select status::text from reservation where id = $1', [
      reservationId,
    ]);
    expect(rows[0]).toEqual({ status: 'CONFIRMED' });
  });
});

describe('enqueueGuestMessage', () => {
  it('canais pedidos limitam os elegíveis e a repetição não duplica', async () => {
    setWhatsAppClientForTests(new FakeWhatsApp());
    const h = await hotel('direct');
    const { reservationId } = await deskReservation(h, { awaitDeposit: true });
    const guestId = await guestOf(reservationId);
    const base = `teste:${reservationId}`;
    const run = (channels?: Array<'WHATSAPP' | 'EMAIL'>) =>
      withTenant(h.tenantId, (tx) =>
        enqueueGuestMessage(tx, h.tenantId, {
          template: 'reserva_confirmada',
          reservationId,
          guestId,
          params: { nome: 'Carlos', codigo: 'X', hotel: h.name, entrada: 'a', saida: 'b' },
          idempotencyBase: base,
          staleAt: new Date(NOW.getTime() + 3_600_000),
          ...(channels ? { channels } : {}),
          now: NOW,
        }),
      );
    expect((await run(['EMAIL'])).queued).toEqual(['EMAIL']);
    // De novo com os dois: o e-mail já existe, só o WhatsApp entra.
    expect((await run()).queued).toEqual(['WHATSAPP']);
    expect((await run()).queued).toEqual([]);
    expect(await messagesOf(reservationId)).toHaveLength(2);
  });
});

/** Form das actions da ficha: só a reserva. */
function reservationForm(reservationId: string): FormData {
  const form = new FormData();
  form.set('reservationId', reservationId);
  return form;
}

interface AuditRow {
  actor_user_id: string | null;
  entity: string;
  entity_id: string | null;
  metadata: Record<string, unknown>;
}

async function queuedAudits(tenantId: string): Promise<AuditRow[]> {
  const { rows } = await owner.query<AuditRow>(
    `select actor_user_id, entity, entity_id, metadata from audit_log
      where tenant_id = $1 and action = 'message.queued' order by created_at, id`,
    [tenantId],
  );
  return rows;
}

const SUSPENDED = 'Assinatura suspensa. Só o dono pode reativar, na página Assinatura.';

describe('envio manual pela ficha (pré-check-in e link de pagamento)', () => {
  it('pré-check-in: link novo na fila por canal, audit message.queued sem contato', async () => {
    setWhatsAppClientForTests(new FakeWhatsApp());
    const h = await hotel('manualpre');
    const { reservationId } = await deskReservation(h);
    requestHeaders = h.headers;
    expect(await manualMessageChannels(h.headers, h.slug, reservationId)).toEqual([
      'WHATSAPP',
      'EMAIL',
    ]);

    const result = await sendPrecheckinMessageAction(h.slug, null, reservationForm(reservationId));
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    expect(result.value.queued).toEqual(['WHATSAPP', 'EMAIL']);
    const token = result.value.url.split('/pre-checkin/')[1]!;
    const prefix = createHash('sha256').update(token).digest('hex').slice(0, 16);
    const { rows: pre } = await owner.query<{ id: string }>(
      'select id from pre_checkin where reservation_id = $1',
      [reservationId],
    );
    const preCheckinId = pre[0]!.id;

    const rows = (await messagesOf(reservationId)).filter((r) => r.template === 'pre_checkin');
    expect(rows.map((r) => r.idempotency_key).sort()).toEqual([
      `pre_checkin:${preCheckinId}:${prefix}:EMAIL`,
      `pre_checkin:${preCheckinId}:${prefix}:WHATSAPP`,
    ]);
    const { rows: tz } = await owner.query<{ timezone: string }>(
      'select timezone from tenant where id = $1',
      [h.tenantId],
    );
    const checkInStart = startOfDayIn(tz[0]!.timezone, '2034-02-10' as LocalDate);
    for (const row of rows) {
      expect(row.status).toBe('QUEUED');
      expect(row.queued_by_user_id).not.toBeNull();
      expect(row.stale_at?.toISOString()).toBe(checkInStart.toISOString());
      expect(row.params_enc).not.toContain(token);
      expect(paramsOf(row)).toEqual({
        nome: 'Carlos',
        hotel: h.name,
        entrada: '10/02/2034',
        botao: token,
      });
    }

    const audits = await queuedAudits(h.tenantId);
    expect(audits).toHaveLength(2);
    for (const audit of audits) {
      expect(audit.actor_user_id).toBe(rows[0]!.queued_by_user_id);
      expect(audit.entity).toBe('message_log');
      const row = rows.find((r) => r.id === audit.entity_id)!;
      expect(audit.metadata).toEqual({
        messageId: row.id,
        template: 'pre_checkin',
        channel: row.channel,
      });
      const text = JSON.stringify(audit.metadata);
      for (const secret of [PHONE, WA_ID, '4321', EMAIL, token]) {
        expect(text).not.toContain(secret);
      }
    }

    // Enviar de novo troca o link (o anterior deixa de valer): duas linhas novas.
    const again = await sendPrecheckinMessageAction(h.slug, null, reservationForm(reservationId));
    expect(again.ok).toBe(true);
    const all = (await messagesOf(reservationId)).filter((r) => r.template === 'pre_checkin');
    expect(all).toHaveLength(4);
  });

  it('link de pagamento: chave pelo prefixo do token, duas vezes = uma linha por canal', async () => {
    setWhatsAppClientForTests(new FakeWhatsApp());
    const h = await hotel('manualpay');
    const { reservationId, code } = await deskReservation(h, { awaitDeposit: true });
    requestHeaders = h.headers;

    const first = await sendPaymentLinkMessageAction(h.slug, null, reservationForm(reservationId));
    expect(first.ok, JSON.stringify(first)).toBe(true);
    if (!first.ok) return;
    expect(first.value.queued).toEqual(['WHATSAPP', 'EMAIL']);
    const { rows: res } = await owner.query<{ public_token: string; hold_expires_at: Date }>(
      'select public_token, hold_expires_at from reservation where id = $1',
      [reservationId],
    );
    const token = res[0]!.public_token;
    expect(first.value.url).toContain(`/reservar/${h.slug}/r/${token}`);
    const prefix = createHash('sha256').update(token).digest('hex').slice(0, 16);

    const second = await sendPaymentLinkMessageAction(h.slug, null, reservationForm(reservationId));
    expect(second.ok && second.value.queued).toEqual([]);

    const rows = await messagesOf(reservationId);
    expect(rows.map((r) => r.idempotency_key)).toEqual([
      `link_pagamento:${reservationId}:${prefix}:EMAIL`,
      `link_pagamento:${reservationId}:${prefix}:WHATSAPP`,
    ]);
    for (const row of rows) {
      expect(row.template).toBe('link_pagamento');
      expect(row.stale_at?.toISOString()).toBe(res[0]!.hold_expires_at.toISOString());
      expect(paramsOf(row)).toEqual({
        nome: 'Carlos',
        codigo: code,
        hotel: h.name,
        botao: `${h.slug}/r/${token}`,
      });
    }
    // Só as duas linhas novas viram audit: a repetição não grava nada.
    expect(await queuedAudits(h.tenantId)).toHaveLength(2);
  });

  it('sem WhatsApp autorizado nem e-mail: recusa e não troca o link', async () => {
    setWhatsAppClientForTests(new FakeWhatsApp());
    const h = await hotel('manualnone');
    const { reservationId } = await deskReservation(h, {
      whatsappOptIn: false,
      email: '',
      awaitDeposit: true,
    });
    requestHeaders = h.headers;
    expect(await manualMessageChannels(h.headers, h.slug, reservationId)).toEqual([]);
    const pre = await sendPrecheckinMessageAction(h.slug, null, reservationForm(reservationId));
    expect(pre).toMatchObject({ ok: false });
    expect((pre as { error: string }).error).toMatch(/WhatsApp autorizado nem e-mail/);
    const pay = await sendPaymentLinkMessageAction(h.slug, null, reservationForm(reservationId));
    expect(pay).toMatchObject({ ok: false });
    const { rows } = await owner.query(
      `select (select count(*)::int from pre_checkin where reservation_id = $1) as pre,
              (select public_token from reservation where id = $1) as token`,
      [reservationId],
    );
    expect(rows[0]).toEqual({ pre: 0, token: null });
    expect(await messagesOf(reservationId)).toHaveLength(0);
    expect(await queuedAudits(h.tenantId)).toHaveLength(0);
  });

  it('hotel suspenso: as duas actions recusam sem gravar nada', async () => {
    setWhatsAppClientForTests(new FakeWhatsApp());
    const h = await hotel('manualsusp');
    const { reservationId } = await deskReservation(h, { awaitDeposit: true });
    await owner.query(`update tenant set status = 'SUSPENDED' where id = $1`, [h.tenantId]);
    requestHeaders = h.headers;
    expect(await manualMessageChannels(h.headers, h.slug, reservationId)).toEqual([]);
    const pre = await sendPrecheckinMessageAction(h.slug, null, reservationForm(reservationId));
    expect(pre).toMatchObject({ ok: false, error: SUSPENDED });
    const pay = await sendPaymentLinkMessageAction(h.slug, null, reservationForm(reservationId));
    expect(pay).toMatchObject({ ok: false, error: SUSPENDED });
    expect(await messagesOf(reservationId)).toHaveLength(0);
    expect(await queuedAudits(h.tenantId)).toHaveLength(0);
  });
});

describe('cancelar a reserva cancela a fila', () => {
  it('as linhas QUEUED viram CANCELLED', async () => {
    setWhatsAppClientForTests(new FakeWhatsApp());
    const h = await hotel('cancel');
    const { reservationId } = await deskReservation(h);
    expect(await messagesOf(reservationId)).toHaveLength(2);
    // Uma já enviada fica como está.
    await owner.query(
      `update message_log set status = 'SENT', sent_at = now()
        where reservation_id = $1 and channel = 'EMAIL'`,
      [reservationId],
    );
    await cancelReservation(h.headers, h.slug, { reservationId }, { now: () => NOW });
    const rows = await messagesOf(reservationId);
    expect(Object.fromEntries(rows.map((r) => [r.channel, r.status]))).toEqual({
      WHATSAPP: 'CANCELLED',
      EMAIL: 'SENT',
    });
  });

  it('as duas QUEUED viram CANCELLED', async () => {
    setWhatsAppClientForTests(new FakeWhatsApp());
    const h = await hotel('cancel2');
    const { reservationId } = await deskReservation(h);
    await cancelReservation(h.headers, h.slug, { reservationId }, { now: () => NOW });
    const rows = await messagesOf(reservationId);
    expect(rows.map((r) => r.status)).toEqual(['CANCELLED', 'CANCELLED']);
  });
});
