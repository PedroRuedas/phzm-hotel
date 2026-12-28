import { randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createRoomType } from '@/modules/inventory/inventory';
import {
  NO_WHATSAPP_TEXT,
  failedMessagesSince,
  reservationMessages,
} from '@/modules/messages/view';
import { createDeskReservation } from '@/modules/reservations/desk';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { ForbiddenError, NotFoundError } from '@/server/auth/errors';
import { db } from '@/server/db/client';
import { lookupHash } from '@/server/security/secrets';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner, deleteTenantAsOwner } from '../setup/factories';

process.env.PAYMENTS_ENCRYPTION_KEY = randomBytes(32).toString('base64');

const PASSWORD = 'senha-super-segura';
const NOW = new Date('2034-03-01T15:00:00.000Z');
const DAY = 24 * 3_600_000;
let owner: pg.Client;
const tenants: string[] = [];
const suppressed: string[] = [];

interface Hotel {
  tenantId: string;
  slug: string;
  headers: Headers;
  desk: Headers;
  cleaning: Headers;
  roomTypeId: string;
  ratePlanId: string;
}

async function member(tenantId: string, tag: string, role: string): Promise<Headers> {
  const email = `${tag}@example.com`;
  const res = await getAuth().api.signUpEmail({ body: { name: tag, email, password: PASSWORD } });
  await owner.query(
    `insert into member (id, organization_id, user_id, role, created_at)
     values (gen_random_uuid(), $1, $2, $3, now())`,
    [tenantId, res.user.id, role],
  );
  return signInHeaders(email, PASSWORD);
}

async function hotel(tag: string): Promise<Hotel> {
  const suffix = `msgview-${tag}-${randomUUID().slice(0, 6)}`;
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
  const { rows } = await owner.query<{ id: string }>(
    'select id from rate_plan where room_type_id = $1',
    [type.id],
  );
  return {
    tenantId: reg.tenantId,
    slug,
    headers,
    desk: await member(reg.tenantId, `${suffix}-recepcao`, 'front_desk'),
    cleaning: await member(reg.tenantId, `${suffix}-limpeza`, 'housekeeping'),
    roomTypeId: type.id,
    ratePlanId: rows[0]!.id,
  };
}

/** Um número de celular novo por teste: a supressão é global (vale para todos os hotéis). */
function newPhone(): { phone: string; waId: string } {
  const digits = String(Math.floor(Math.random() * 1e8)).padStart(8, '0');
  return { phone: `+55119${digits}`, waId: `55119${digits}` };
}

async function reservation(
  h: Hotel,
  guest: { name: string; phone?: string; email?: string },
  opts: { whatsappOptIn?: boolean } = {},
): Promise<{ reservationId: string; code: string; guestId: string }> {
  const roomId = (await createRoomAsOwner(owner, h.tenantId, h.roomTypeId)).id;
  const r = await createDeskReservation(h.headers, h.slug, {
    guest,
    stays: [
      {
        roomId,
        ratePlanId: h.ratePlanId,
        checkIn: '2034-03-10',
        checkOut: '2034-03-12',
        adults: 1,
      },
    ],
    whatsappOptIn: opts.whatsappOptIn ?? false,
  });
  const { rows } = await owner.query<{ guest_id: string }>(
    'select guest_id from reservation where id = $1',
    [r.reservationId],
  );
  return { reservationId: r.reservationId, code: r.code, guestId: rows[0]!.guest_id };
}

interface MessageRow {
  template: string;
  channel?: 'WHATSAPP' | 'EMAIL';
  status: string;
  createdAt: Date;
  sentAt?: Date | null;
  deliveredAt?: Date | null;
  readAt?: Date | null;
  failedAt?: Date | null;
  metaCode?: string | null;
  lastError?: string | null;
}

/** Linha do outbox gravada direto (o envio e o webhook têm os próprios testes). */
async function message(
  h: Hotel,
  r: { reservationId: string; guestId: string },
  row: MessageRow,
): Promise<string> {
  const id = randomUUID();
  await owner.query(
    `insert into message_log
       (id, tenant_id, reservation_id, guest_id, channel, template, status, idempotency_key,
        to_last4, created_at, sent_at, delivered_at, read_at, failed_at, meta_code, last_error)
     values ($1, $2, $3, $4, $5::message_channel, $6, $7::message_status, $8, '4321',
             $9, $10, $11, $12, $13, $14, $15)`,
    [
      id,
      h.tenantId,
      r.reservationId,
      r.guestId,
      row.channel ?? 'WHATSAPP',
      row.template,
      row.status,
      `teste:${id}`,
      row.createdAt,
      row.sentAt ?? null,
      row.deliveredAt ?? null,
      row.readAt ?? null,
      row.failedAt ?? null,
      row.metaCode ?? null,
      row.lastError ?? null,
    ],
  );
  return id;
}

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  for (const lookup of suppressed) {
    await owner.query('delete from whatsapp_suppression where to_lookup = $1', [lookup]);
  }
  for (const id of tenants) await deleteTenantAsOwner(owner, id);
  await owner.end();
  await db.$disconnect();
});

describe('reservationMessages', () => {
  it('lista os avisos em palavras, com o motivo do 131026, a autorização e a supressão', async () => {
    const h = await hotel('lista');
    const { phone, waId } = newPhone();
    const r = await reservation(h, { name: 'Ana Lima', phone }, { whatsappOptIn: true });
    // Fora do que o teste grava: a confirmação que a reserva já enfileirou (se houver).
    await owner.query('delete from message_log where reservation_id = $1', [r.reservationId]);

    const failed = await message(h, r, {
      template: 'reserva_confirmada',
      status: 'FAILED',
      createdAt: new Date(NOW.getTime() - 3 * DAY),
      failedAt: new Date(NOW.getTime() - 3 * DAY + 60_000),
      metaCode: '131026',
      lastError: 'WA_131026',
    });
    const delivered = await message(h, r, {
      template: 'lembrete_checkin',
      channel: 'EMAIL',
      status: 'DELIVERED',
      createdAt: new Date(NOW.getTime() - 2 * DAY),
      sentAt: new Date(NOW.getTime() - 2 * DAY + 1000),
      deliveredAt: new Date(NOW.getTime() - 2 * DAY + 5000),
    });
    const other = await message(h, r, {
      template: 'link_pagamento',
      status: 'FAILED',
      createdAt: new Date(NOW.getTime() - DAY),
      failedAt: new Date(NOW.getTime() - DAY),
      metaCode: '131049',
      lastError: 'WA_131049',
    });
    const queued = await message(h, r, {
      template: 'pre_checkin',
      status: 'QUEUED',
      createdAt: NOW,
    });

    const view = await reservationMessages(h.desk, h.slug, r.reservationId);
    expect(view.optIn.state).toBe('OPTED_IN');
    expect(view.optIn.at).toBeInstanceOf(Date);
    expect(view.suppressed).toBe(false);
    expect(view.items).toEqual([
      {
        id: queued,
        label: 'Link da ficha',
        channel: 'WHATSAPP',
        status: 'QUEUED',
        statusText: 'Na fila',
        at: NOW,
      },
      {
        id: other,
        label: 'Link de pagamento',
        channel: 'WHATSAPP',
        status: 'FAILED',
        statusText: 'Não entregue',
        at: new Date(NOW.getTime() - DAY),
      },
      {
        id: delivered,
        label: 'Lembrete de chegada',
        channel: 'EMAIL',
        status: 'DELIVERED',
        statusText: 'Entregue',
        at: new Date(NOW.getTime() - 2 * DAY + 5000),
      },
      {
        id: failed,
        label: 'Confirmação',
        channel: 'WHATSAPP',
        status: 'FAILED',
        statusText: 'Não entregue: o número não tem WhatsApp',
        at: new Date(NOW.getTime() - 3 * DAY + 60_000),
      },
    ]);
    expect(NO_WHATSAPP_TEXT).toBe('Não entregue: o número não tem WhatsApp');
    // Nada de telefone, hash de busca ou parâmetros na resposta da tela.
    const text = JSON.stringify(view);
    expect(text).not.toContain(waId);
    expect(text).not.toContain(lookupHash(waId));

    // "PARAR" pelo WhatsApp: a supressão global aparece no cartão.
    const lookup = lookupHash(waId);
    suppressed.push(lookup);
    await owner.query('select public.whatsapp_suppress($1)', [lookup]);
    expect((await reservationMessages(h.desk, h.slug, r.reservationId)).suppressed).toBe(true);
  });

  it('sem autorização: estado NONE sem data; saída pela ficha: OPTED_OUT com a data', async () => {
    const h = await hotel('optin');
    const r = await reservation(h, { name: 'Bruno Costa', phone: newPhone().phone });
    const none = await reservationMessages(h.desk, h.slug, r.reservationId);
    expect(none).toEqual({ optIn: { state: 'NONE', at: null }, suppressed: false, items: [] });

    const outAt = new Date('2034-02-20T12:00:00.000Z');
    await owner.query(
      `update guest set whatsapp_opt_in_at = $2, whatsapp_opt_out_at = $3 where id = $1`,
      [r.guestId, new Date('2034-02-10T12:00:00.000Z'), outAt],
    );
    const out = await reservationMessages(h.desk, h.slug, r.reservationId);
    expect(out.optIn).toEqual({ state: 'OPTED_OUT', at: outAt });
  });

  it('a limpeza não vê (ForbiddenError); reserva de outro hotel ou id malformado → NotFoundError', async () => {
    const a = await hotel('perm-a');
    const b = await hotel('perm-b');
    const r = await reservation(b, { name: 'Carla Dias' });
    await expect(reservationMessages(a.cleaning, a.slug, r.reservationId)).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    await expect(reservationMessages(a.desk, a.slug, r.reservationId)).rejects.toBeInstanceOf(
      NotFoundError,
    );
    await expect(reservationMessages(a.desk, a.slug, 'nao-e-uuid')).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });
});

describe('failedMessagesSince', () => {
  it('traz só as FAILED dos últimos 7 dias deste hotel, a mais recente primeiro', async () => {
    const h = await hotel('hoje');
    const other = await hotel('hoje-outro');
    const r = await reservation(h, { name: 'Ana Lima' });
    const r2 = await reservation(h, { name: 'Bruno Costa' });
    const rOther = await reservation(other, { name: 'Carla Dias' });

    await message(h, r, {
      template: 'reserva_confirmada',
      status: 'FAILED',
      createdAt: new Date(NOW.getTime() - 2 * DAY),
      failedAt: new Date(NOW.getTime() - 2 * DAY),
      metaCode: '131026',
    });
    await message(h, r2, {
      template: 'lembrete_checkin',
      status: 'FAILED',
      createdAt: new Date(NOW.getTime() - 6 * DAY),
      failedAt: new Date(NOW.getTime() - 6 * DAY),
    });
    // Mais de 7 dias: fica de fora.
    await message(h, r, {
      template: 'link_pagamento',
      status: 'FAILED',
      createdAt: new Date(NOW.getTime() - 8 * DAY),
      failedAt: new Date(NOW.getTime() - 8 * DAY),
    });
    // Entregue e na fila: não são falhas.
    await message(h, r, {
      template: 'pre_checkin',
      status: 'DELIVERED',
      createdAt: new Date(NOW.getTime() - DAY),
      deliveredAt: new Date(NOW.getTime() - DAY),
    });
    await message(h, r, { template: 'pre_checkin', status: 'QUEUED', createdAt: NOW });
    // Outro hotel: nunca aparece.
    await message(other, rOther, {
      template: 'reserva_confirmada',
      status: 'FAILED',
      createdAt: new Date(NOW.getTime() - DAY),
      failedAt: new Date(NOW.getTime() - DAY),
    });

    const list = await failedMessagesSince(h.desk, h.slug, NOW);
    expect(list).toEqual([
      { reservationCode: r.code, label: 'Confirmação', at: new Date(NOW.getTime() - 2 * DAY) },
      {
        reservationCode: r2.code,
        label: 'Lembrete de chegada',
        at: new Date(NOW.getTime() - 6 * DAY),
      },
    ]);
    expect(await failedMessagesSince(h.headers, h.slug, NOW)).toHaveLength(2);
    expect(await failedMessagesSince(other.desk, other.slug, NOW)).toHaveLength(1);
  });

  it('sem falhas: lista vazia; a limpeza não vê (ForbiddenError)', async () => {
    const h = await hotel('hoje-vazio');
    expect(await failedMessagesSince(h.desk, h.slug, NOW)).toEqual([]);
    await expect(failedMessagesSince(h.cleaning, h.slug, NOW)).rejects.toBeInstanceOf(
      ForbiddenError,
    );
  });
});
