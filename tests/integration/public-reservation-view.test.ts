import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { LocalDate } from '@/lib/dates';
import { createPublicReservation } from '@/modules/booking/public-booking';
import {
  getPublicReservationStatus,
  getPublicReservationView,
  maskEmail,
} from '@/modules/booking/public-reservation-view';
import { createRoomType } from '@/modules/inventory/inventory';
import { confirmDeposit } from '@/modules/reservations/deposit';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { db } from '@/server/db/client';
import { RateLimitedError } from '@/server/security/rate-limit';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner } from '../setup/factories';

const PASSWORD = 'senha-super-segura';
const NOW = new Date('2034-01-05T15:30:00.000Z');
const CHECK_IN = '2034-02-10' as LocalDate;
const CHECK_OUT = '2034-02-12' as LocalDate;
let owner: pg.Client;

interface Hotel {
  tenantId: string;
  slug: string;
  headers: Headers;
  roomTypeId: string;
  planId: string;
}

function ip(): string {
  return `teste-${randomUUID()}`;
}

/** Hotel com a reserva pelo site ligada, um tipo (Standard) e um quarto. */
async function hotel(tag: string): Promise<Hotel> {
  const suffix = `view-${tag}-${randomUUID().slice(0, 6)}`;
  const email = `${suffix}@example.com`;
  const slug = `hotel-${suffix}`;
  const reg = await registerHotel({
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
  await owner.query(
    `insert into tenant_settings (tenant_id, public_booking_enabled, pix_key, pix_key_type,
                                  pix_holder_name, whatsapp_contact, updated_at)
     values ($1, true, 'pix@pousada.com', 'EMAIL', 'Pousada Teste', '+5511999990000', now())`,
    [reg.tenantId],
  );
  await createRoomAsOwner(owner, reg.tenantId, type.id, { name: '101' });
  const { rows } = await owner.query<{ id: string }>(
    'select id from rate_plan where room_type_id = $1',
    [type.id],
  );
  return { tenantId: reg.tenantId, slug, headers, roomTypeId: type.id, planId: rows[0]!.id };
}

async function reserve(h: Hotel, email = 'joana.lima@gmail.com') {
  return createPublicReservation(
    h.slug,
    {
      guest: { name: 'Joana Lima', phone: '+5511987654321', email },
      items: [
        {
          roomTypeId: h.roomTypeId,
          ratePlanId: h.planId,
          checkIn: CHECK_IN,
          checkOut: CHECK_OUT,
          adults: 2,
          children: 1,
        },
      ],
      consent: true,
    },
    ip(),
    { now: () => NOW },
  );
}

async function reservationId(tenantId: string, code: string): Promise<string> {
  const { rows } = await owner.query<{ id: string }>(
    'select id from reservation where tenant_id = $1 and code = $2',
    [tenantId, code],
  );
  return rows[0]!.id;
}

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  await owner.end();
  await db.$disconnect();
});

describe('maskEmail', () => {
  it('mostra só a primeira letra do usuário e do domínio', () => {
    expect(maskEmail('joana.lima@gmail.com')).toBe('j***@g***.com');
    expect(maskEmail('Maria@pousada.com.br')).toBe('M***@p***.com.br');
    expect(maskEmail('a@b')).toBe('a***@b***');
  });
});

describe('getPublicReservationView', () => {
  it('reserva pendente: resumo, sinal, Pix do hotel e dados do hóspede mascarados', async () => {
    const h = await hotel('pending');
    const { token, code } = await reserve(h);
    const view = await getPublicReservationView(h.slug, token);

    expect(view).not.toBeNull();
    expect(view!.code).toBe(code);
    expect(view!.status).toBe('PENDING');
    expect(view!.holdExpiresAt).toBe(new Date(NOW.getTime() + 30 * 60_000).toISOString());
    expect(view!.total).toBe(50000);
    expect(view!.depositAmount).toBe(15000);
    expect(view!.stays).toEqual([
      {
        roomTypeName: 'Standard',
        checkIn: CHECK_IN,
        checkOut: CHECK_OUT,
        nights: 2,
        adults: 2,
        children: 1,
      },
    ]);
    expect(view!.guest).toEqual({ name: 'Joana Lima', email: 'j***@g***.com' });
    expect(view!.pix).toEqual({
      key: 'pix@pousada.com',
      keyType: 'EMAIL',
      holderName: 'Pousada Teste',
    });
    expect(view!.policy).toEqual({ kind: 'FLEXIBLE', freeUntilDays: 1, refundPctAfter: 0 });
    expect(view!.hotel).toMatchObject({ whatsappContact: '+5511999990000', brand: null });
    expect(view!.hotel.name).toMatch(/^Hotel view-pending/);
    // Nada de dado completo do hóspede nem do banco na view pública.
    const json = JSON.stringify(view);
    expect(json).not.toContain('joana.lima@gmail.com');
    expect(json).not.toContain('+5511987654321');
    expect(json).not.toContain(h.tenantId);
  });

  it('reserva confirmada: sem os dados Pix', async () => {
    const h = await hotel('confirmed');
    const { token, code } = await reserve(h);
    await confirmDeposit(
      h.headers,
      h.slug,
      { reservationId: await reservationId(h.tenantId, code), method: 'PIX_MANUAL' },
      { now: () => NOW },
    );
    const view = await getPublicReservationView(h.slug, token);
    expect(view!.status).toBe('CONFIRMED');
    expect(view!.pix).toBeNull();
  });

  it('Review Focus 5: token do hotel B na URL do hotel A dá null, igual a token inexistente', async () => {
    const a = await hotel('a');
    const b = await hotel('b');
    const { token: tokenA } = await reserve(a);
    const { token: tokenB } = await reserve(b);

    const crossed = await getPublicReservationView(a.slug, tokenB);
    const missing = await getPublicReservationView(a.slug, 'A'.repeat(43));
    expect(crossed).toBeNull();
    expect(missing).toBeNull();
    expect(crossed).toStrictEqual(missing);
    // O token de B continua valendo na URL de B; e o de A na de A.
    expect((await getPublicReservationView(b.slug, tokenB))?.status).toBe('PENDING');
    expect((await getPublicReservationView(a.slug, tokenA))?.status).toBe('PENDING');
    // Slug inexistente ou fora do formato e token malformado: o mesmo null.
    expect(await getPublicReservationView('nao-existe-hotel-xyz', tokenA)).toBeNull();
    expect(await getPublicReservationView('../Slug Ruim', tokenA)).toBeNull();
    expect(await getPublicReservationView(a.slug, "x' or 1=1 --")).toBeNull();
  });

  it('status para o polling: só status e prazo, mesmo limite da busca e null para token alheio', async () => {
    const a = await hotel('status-a');
    const b = await hotel('status-b');
    const { token } = await reserve(a);
    const { token: tokenB } = await reserve(b);

    const status = await getPublicReservationStatus(a.slug, token, ip());
    expect(status).toEqual({
      status: 'PENDING',
      holdExpiresAt: new Date(NOW.getTime() + 30 * 60_000).toISOString(),
    });
    expect(await getPublicReservationStatus(a.slug, tokenB, ip())).toBeNull();

    // Mesma chave da busca: 60 por IP por minuto.
    const same = ip();
    for (let i = 0; i < 60; i++) await getPublicReservationStatus(a.slug, token, same);
    await expect(getPublicReservationStatus(a.slug, token, same)).rejects.toBeInstanceOf(
      RateLimitedError,
    );
  });

  it('hotel suspenso: a página e o polling dão null (igual a token inexistente)', async () => {
    const h = await hotel('suspenso');
    const { token } = await reserve(h);
    await owner.query(`update tenant set status = 'SUSPENDED' where id = $1`, [h.tenantId]);
    expect(await getPublicReservationView(h.slug, token)).toBeNull();
    expect(await getPublicReservationStatus(h.slug, token, ip())).toBeNull();
  });
});
