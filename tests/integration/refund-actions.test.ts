import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

let requestHeaders = new Headers();
vi.mock('next/headers', () => ({ headers: async () => requestHeaders }));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));

import { cancelReservationAction } from '@/app/(app)/[tenantSlug]/mapa/actions';
import { cancelFromFolioAction } from '@/app/(app)/[tenantSlug]/reservas/actions';
import { createRoomType } from '@/modules/inventory/inventory';
import { CANCELLATION_TEMPLATES } from '@/modules/rates/policy';
import { createDeskReservation } from '@/modules/reservations/desk';
import { recordDeskPayment } from '@/modules/reservations/payments';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { db } from '@/server/db/client';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner } from '../setup/factories';

/**
 * Cancelar pelas actions (mapa e ficha) com o relógio real. Entrada em 2034, política
 * Moderada: hoje está bem antes do prazo, então o reembolso é 100% do pago (R$ 30,00).
 */
const PASSWORD = 'senha-super-segura';
const CHANGED = /^O reembolso desta reserva é de R\$\s30,00\. Confira o valor na ficha/;
let owner: pg.Client;

async function setup(tag: string) {
  const suffix = `refact-${tag}-${randomUUID().slice(0, 6)}`;
  const slug = `hotel-${suffix}`;
  const reg = await registerHotel({
    acceptTerms: true,
    ownerName: 'Maria Souza',
    email: `${suffix}@example.com`,
    password: PASSWORD,
    hotelName: `Hotel ${suffix}`,
    slug,
  });
  const ownerHeaders = await signInHeaders(`${suffix}@example.com`, PASSWORD);
  const managerEmail = `${suffix}-gerente@example.com`;
  const res = await getAuth().api.signUpEmail({
    body: { name: 'Gerente', email: managerEmail, password: PASSWORD },
  });
  await owner.query(
    `insert into member (id, organization_id, user_id, role, created_at)
     values (gen_random_uuid(), $1, $2, 'manager', now())`,
    [reg.tenantId, res.user.id],
  );
  const manager = await signInHeaders(managerEmail, PASSWORD);
  const type = await createRoomType(ownerHeaders, slug, {
    name: 'Standard',
    baseOccupancy: 2,
    maxOccupancy: 3,
    basePrice: 25000,
  });
  const { rows } = await owner.query<{ id: string }>(
    'select id from rate_plan where room_type_id = $1',
    [type.id],
  );
  const book = async (paid: number) => {
    const roomId = (await createRoomAsOwner(owner, reg.tenantId, type.id)).id;
    const { reservationId } = await createDeskReservation(ownerHeaders, slug, {
      guest: { name: 'João da Silva' },
      stays: [
        {
          roomId,
          ratePlanId: rows[0]!.id,
          checkIn: '2034-02-10',
          checkOut: '2034-02-12',
          adults: 2,
        },
      ],
    });
    await owner.query('update reservation set policy_snapshot = $2 where id = $1', [
      reservationId,
      JSON.stringify(CANCELLATION_TEMPLATES.MODERATE),
    ]);
    if (paid > 0) {
      await recordDeskPayment(ownerHeaders, slug, {
        reservationId,
        method: 'PIX_MANUAL',
        kind: 'DEPOSIT',
        amount: paid,
      });
    }
    return reservationId;
  };
  return { slug, manager, book };
}

function cancelForm(reservationId: string, extra: Record<string, string> = {}): FormData {
  const form = new FormData();
  form.set('reservationId', reservationId);
  for (const [k, v] of Object.entries(extra)) form.set(k, v);
  return form;
}

async function snapshot(reservationId: string) {
  const { rows } = await owner.query<{ status: string; refunds: number }>(
    `select r.status::text as status,
            (select count(*)::int from payment p
              where p.reservation_id = r.id and p.kind = 'REFUND') as refunds
       from reservation r where r.id = $1`,
    [reservationId],
  );
  return rows[0];
}

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  await owner.end();
  await db.$disconnect();
});

describe('cancelar pelo mapa (sem prévia do reembolso)', () => {
  it('reserva paga: recusa com o valor e manda para a ficha; nada gravado', async () => {
    const h = await setup('mapa');
    const reservationId = await h.book(3000);
    requestHeaders = h.manager;
    const result = await cancelReservationAction(h.slug, null, cancelForm(reservationId));
    expect(result).toMatchObject({ ok: false });
    expect((result as { error: string }).error).toMatch(CHANGED);
    expect(await snapshot(reservationId)).toEqual({ status: 'CONFIRMED', refunds: 0 });
  });

  it('Gerente pelo mapa com o valor confirmado: grava o estorno', async () => {
    const h = await setup('mapa-ok');
    const reservationId = await h.book(3000);
    requestHeaders = h.manager;
    const wrong = await cancelReservationAction(
      h.slug,
      null,
      cancelForm(reservationId, { expectedRefund: '1500' }),
    );
    expect(wrong).toMatchObject({ ok: false });
    expect(await snapshot(reservationId)).toEqual({ status: 'CONFIRMED', refunds: 0 });

    const result = await cancelReservationAction(
      h.slug,
      null,
      cancelForm(reservationId, { expectedRefund: '3000' }),
    );
    expect(result).toMatchObject({ ok: true });
    expect((result as { message: string }).message).toMatch(/Estorno de R\$\s30,00 registrado/);
    expect(await snapshot(reservationId)).toEqual({ status: 'CANCELLED', refunds: 1 });
  });

  it('reserva sem pagamento: cancela pelo mapa normalmente', async () => {
    const h = await setup('mapa-zero');
    const reservationId = await h.book(0);
    requestHeaders = h.manager;
    const result = await cancelReservationAction(h.slug, null, cancelForm(reservationId));
    expect(result).toMatchObject({ ok: true, message: 'Reserva cancelada.' });
    expect(await snapshot(reservationId)).toEqual({ status: 'CANCELLED', refunds: 0 });
  });
});

describe('cancelar pela ficha', () => {
  it('"Cancelado pelo hotel" com o valor de 100% confirmado', async () => {
    const h = await setup('ficha');
    const reservationId = await h.book(3000);
    requestHeaders = h.manager;
    const result = await cancelFromFolioAction(
      h.slug,
      null,
      cancelForm(reservationId, { byHotel: 'on', expectedRefund: '3000', refundMethod: 'CASH' }),
    );
    expect(result).toMatchObject({ ok: true });
    expect(await snapshot(reservationId)).toEqual({ status: 'CANCELLED', refunds: 1 });
  });

  it('valor confirmado malformado conta como não confirmado: recusa sem gravar', async () => {
    const h = await setup('ficha-bad');
    const reservationId = await h.book(3000);
    requestHeaders = h.manager;
    const result = await cancelFromFolioAction(
      h.slug,
      null,
      cancelForm(reservationId, { expectedRefund: 'abc' }),
    );
    expect(result).toMatchObject({
      ok: false,
      fieldErrors: { expectedRefund: expect.any(String) },
    });
    expect(await snapshot(reservationId)).toEqual({ status: 'CONFIRMED', refunds: 0 });
  });
});
