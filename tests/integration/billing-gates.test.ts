import { randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Antes do primeiro `sealSecret`: o documento da cobrança é cifrado com esta chave.
process.env.PAYMENTS_ENCRYPTION_KEY = randomBytes(32).toString('base64');

import type { LocalDate } from '@/lib/dates';
import {
  canCreateReservations,
  SubscriptionRestrictedError,
  SubscriptionSuspendedError,
} from '@/modules/billing/gates';
import { createSubscriptionCharge, saveBillingDocument } from '@/modules/billing/subscription';
import { createPublicReservation } from '@/modules/booking/public-booking';
import { getPublicReservationView } from '@/modules/booking/public-reservation-view';
import { getPublicBookingPage, resolvePublicHotel } from '@/modules/booking/public-search';
import { createRoom, createRoomType, listInventory } from '@/modules/inventory/inventory';
import { FakeMp } from '@/modules/payments/mp/fake-client';
import { syncMpPayment } from '@/modules/payments/sync';
import { moveStay } from '@/modules/reservations/change';
import { addFolioItem, voidFolioItem } from '@/modules/reservations/charges';
import { createDeskReservation } from '@/modules/reservations/desk';
import { getReservationFolio } from '@/modules/reservations/folio';
import { checkIn, checkOut } from '@/modules/reservations/lifecycle';
import { recordDeskPayment } from '@/modules/reservations/payments';
import { refundCredit, RefundExceedsPaidError } from '@/modules/reservations/refunds';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { db } from '@/server/db/client';
import { sealSecret } from '@/server/security/secrets';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner, deleteTenantAsOwner } from '../setup/factories';

const PASSWORD = 'senha-super-segura';
const CHECK_IN = '2034-02-10' as LocalDate;
const CHECK_OUT = '2034-02-12' as LocalDate;
/** Hoje no hotel: o dia da entrada (12:00 em São Paulo). */
const ARRIVAL = new Date('2034-02-10T15:00:00.000Z');
/** Dia da saída, 10:00 em São Paulo. */
const DEPARTURE = new Date('2034-02-12T13:00:00.000Z');
const NIGHTLY = 25000;

let owner: pg.Client;
const tenants: string[] = [];

interface Hotel {
  tenantId: string;
  slug: string;
  headers: Headers;
  roomTypeId: string;
  ratePlanId: string;
  roomIds: string[];
}

const ip = () => `teste-${randomUUID()}`;

/** Hotel com a vitrine ligada (Pix manual), um tipo Standard e dois quartos. */
async function hotel(tag: string): Promise<Hotel> {
  const suffix = `gate-${tag}-${randomUUID().slice(0, 6)}`;
  const email = `${suffix}@example.com`;
  const slug = `hotel-${suffix}`;
  const reg = await registerHotel({
    acceptTerms: true,
    ownerName: 'Maria Souza Lima',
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
    basePrice: NIGHTLY,
  });
  await owner.query(
    `insert into tenant_settings (tenant_id, public_booking_enabled, pix_key, pix_key_type,
                                  pix_holder_name, whatsapp_contact, updated_at)
     values ($1, true, 'pix@pousada.com', 'EMAIL', 'Pousada Teste', '+5511999990000', now())`,
    [reg.tenantId],
  );
  const roomIds = [
    (await createRoomAsOwner(owner, reg.tenantId, type.id, { name: '101' })).id,
    (await createRoomAsOwner(owner, reg.tenantId, type.id, { name: '102' })).id,
  ];
  const { rows } = await owner.query<{ id: string }>(
    'select id from rate_plan where room_type_id = $1',
    [type.id],
  );
  return {
    tenantId: reg.tenantId,
    slug,
    headers,
    roomTypeId: type.id,
    ratePlanId: rows[0]!.id,
    roomIds,
  };
}

async function setStatus(h: Hotel, status: string): Promise<void> {
  await owner.query('update tenant set status = $1::tenant_status where id = $2', [
    status,
    h.tenantId,
  ]);
}

const deskInput = (h: Hotel, roomId: string) => ({
  guest: { name: 'João da Silva' },
  stays: [{ roomId, ratePlanId: h.ratePlanId, checkIn: CHECK_IN, checkOut: CHECK_OUT, adults: 2 }],
});

const publicInput = (h: Hotel) => ({
  guest: { name: 'Joana Lima', phone: '+5511987654321', email: 'joana.lima@gmail.com' },
  items: [
    {
      roomTypeId: h.roomTypeId,
      ratePlanId: h.ratePlanId,
      checkIn: CHECK_IN,
      checkOut: CHECK_OUT,
      adults: 2,
    },
  ],
  consent: true as const,
});

/** Reserva do balcão (com o hotel ainda em teste) já hospedada. */
async function checkedIn(h: Hotel): Promise<{ reservationId: string; code: string }> {
  const created = await createDeskReservation(h.headers, h.slug, deskInput(h, h.roomIds[0]!));
  await checkIn(
    h.headers,
    h.slug,
    { reservationId: created.reservationId },
    { now: () => ARRIVAL },
  );
  return created;
}

async function reservationStatus(reservationId: string): Promise<string> {
  const { rows } = await owner.query<{ status: string }>(
    'select status::text from reservation where id = $1',
    [reservationId],
  );
  return rows[0]!.status;
}

async function reservationCount(tenantId: string): Promise<number> {
  const { rows } = await owner.query<{ n: number }>(
    'select count(*)::int as n from reservation where tenant_id = $1',
    [tenantId],
  );
  return rows[0]!.n;
}

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  for (const id of tenants) await deleteTenantAsOwner(owner, id);
  await owner.end();
  await db.$disconnect();
});

describe('canCreateReservations', () => {
  it('só RESTRICTED e SUSPENDED não criam reserva', () => {
    for (const status of ['TRIAL', 'ACTIVE', 'PAST_DUE'] as const) {
      expect(canCreateReservations(status), status).toBe(true);
    }
    expect(canCreateReservations('RESTRICTED')).toBe(false);
    expect(canCreateReservations('SUSPENDED')).toBe(false);
  });
});

describe('hotel RESTRICTED', () => {
  it('criar reserva no balcão e na vitrine é recusado, com a mensagem da assinatura', async () => {
    const h = await hotel('restr-new');
    await setStatus(h, 'RESTRICTED');
    const desk = createDeskReservation(h.headers, h.slug, deskInput(h, h.roomIds[0]!));
    await expect(desk).rejects.toBeInstanceOf(SubscriptionRestrictedError);
    await expect(desk).rejects.toThrow(
      'Reservas novas estão pausadas até a assinatura ser regularizada.',
    );
    await expect(
      createPublicReservation(h.slug, publicInput(h), ip(), { now: () => ARRIVAL }),
    ).rejects.toBeInstanceOf(SubscriptionRestrictedError);
    expect(await reservationCount(h.tenantId)).toBe(0);
  });

  it('com hóspede hospedado: consumo, estorno, pagamento e check-out funcionam', async () => {
    const h = await hotel('restr-stay');
    const { reservationId } = await checkedIn(h);
    await setStatus(h, 'RESTRICTED');

    const water = await addFolioItem(h.headers, h.slug, {
      reservationId,
      description: 'Água mineral',
      quantity: 2,
      unitPrice: 1200,
    });
    const extra = await addFolioItem(h.headers, h.slug, {
      reservationId,
      description: 'Jantar',
      quantity: 1,
      unitPrice: 3000,
    });
    await voidFolioItem(
      h.headers,
      h.slug,
      { itemId: extra.itemId, reason: 'Lançado errado' },
      { now: () => DEPARTURE },
    );
    expect(water.itemId).toBeTruthy();
    await recordDeskPayment(h.headers, h.slug, {
      reservationId,
      method: 'CASH',
      kind: 'BALANCE',
      amount: 2 * NIGHTLY + 2400,
    });
    await checkOut(h.headers, h.slug, { reservationId }, { now: () => DEPARTURE });
    expect(await reservationStatus(reservationId)).toBe('CHECKED_OUT');
  });

  it('permite mover e remarcar uma estadia existente', async () => {
    const h = await hotel('restr-move');
    const { reservationId } = await createDeskReservation(
      h.headers,
      h.slug,
      deskInput(h, h.roomIds[0]!),
    );
    const {
      rows: [stay],
    } = await owner.query<{ id: string }>('select id from stay where reservation_id = $1', [
      reservationId,
    ]);
    await setStatus(h, 'RESTRICTED');
    await moveStay(h.headers, h.slug, {
      stayId: stay!.id,
      roomId: h.roomIds[1]!,
      checkIn: CHECK_IN,
      checkOut: '2034-02-13',
    });
    const { rows } = await owner.query('select room_id, check_out::text from stay where id = $1', [
      stay!.id,
    ]);
    expect(rows[0]).toEqual({ room_id: h.roomIds[1], check_out: '2034-02-13' });
    expect(await reservationStatus(reservationId)).toBe('CONFIRMED');
  });

  it('confirma o Pix de uma reserva direta criada antes da restrição', async () => {
    const h = await hotel('restr-pix');
    const now = new Date('2034-01-05T15:30:00Z');
    const mp = new FakeMp({ idBase: 1_000_000_000 + Math.floor(Math.random() * 1_000_000_000) });
    await owner.query(
      `insert into mp_connection (tenant_id, mp_user_id, live_mode, access_token_enc,
         expires_at, status, connected_by_user_id, updated_at)
       values ($1, '900100', false, $2, $3, 'CONNECTED', 'u1', now())`,
      [h.tenantId, sealSecret('AT-TESTE'), new Date('2034-03-01')],
    );
    const input = publicInput(h);
    const { token } = await createPublicReservation(
      h.slug,
      { ...input, guest: { ...input.guest, cpf: '529.982.247-25' } },
      ip(),
      { now: () => now, mp },
    );
    const {
      rows: [payment],
    } = await owner.query<{ id: string; reservation_id: string; provider_payment_id: string }>(
      `select p.id, p.reservation_id, p.provider_payment_id from payment p
       join reservation r on r.id = p.reservation_id where r.public_token = $1
       and p.method = 'PIX_MP' and p.status = 'PENDING'`,
      [token],
    );
    expect(payment?.provider_payment_id).toBeTruthy();
    expect(await reservationStatus(payment!.reservation_id)).toBe('PENDING');
    await setStatus(h, 'RESTRICTED');
    mp.approve(payment!.provider_payment_id);
    expect(
      await syncMpPayment(h.tenantId, payment!.provider_payment_id, {
        mp,
        now: () => new Date(now.getTime() + 60_000),
      }),
    ).toBe('CONFIRMED');
    expect(await reservationStatus(payment!.reservation_id)).toBe('CONFIRMED');
    const { rows } = await owner.query('select status, orphan from payment where id = $1', [
      payment!.id,
    ]);
    expect(rows[0]).toEqual({ status: 'APPROVED', orphan: false });
  });

  it('a vitrine fica no ar com bookable false', async () => {
    const h = await hotel('restr-site');
    await setStatus(h, 'RESTRICTED');
    expect(await resolvePublicHotel(h.slug)).toMatchObject({ bookable: false });
    expect(await getPublicBookingPage(h.slug)).toMatchObject({ bookable: false });
    await setStatus(h, 'PAST_DUE');
    expect(await resolvePublicHotel(h.slug)).toMatchObject({ bookable: true });
  });
});

describe('hotel SUSPENDED', () => {
  it('criar quarto (e qualquer ação fora das liberadas) recusa com SubscriptionSuspendedError', async () => {
    const h = await hotel('susp-room');
    await setStatus(h, 'SUSPENDED');
    const room = createRoom(h.headers, h.slug, { roomTypeId: h.roomTypeId, name: '103' });
    await expect(room).rejects.toBeInstanceOf(SubscriptionSuspendedError);
    await expect(room).rejects.toThrow(
      'Assinatura suspensa. Só o dono pode reativar, na página Assinatura.',
    );
    await expect(
      createDeskReservation(h.headers, h.slug, deskInput(h, h.roomIds[0]!)),
    ).rejects.toBeInstanceOf(SubscriptionSuspendedError);
    // Leitura do painel continua (sem ação, e as leituras liberadas).
    await expect(listInventory(h.headers, h.slug)).resolves.toBeTruthy();
    const { rows } = await owner.query<{ n: number }>(
      'select count(*)::int as n from room where tenant_id = $1',
      [h.tenantId],
    );
    expect(rows[0]!.n).toBe(2);
  });

  it('o hóspede hospedado pode consumir, estornar, pagar, receber crédito e fazer check-out', async () => {
    const h = await hotel('susp-out');
    const { reservationId, code } = await checkedIn(h);
    await setStatus(h, 'SUSPENDED');

    await expect(getReservationFolio(h.headers, h.slug, code)).resolves.toBeTruthy();
    await addFolioItem(h.headers, h.slug, {
      reservationId,
      description: 'Água mineral',
      quantity: 1,
      unitPrice: 1200,
    });
    const extra = await addFolioItem(h.headers, h.slug, {
      reservationId,
      description: 'Jantar',
      quantity: 1,
      unitPrice: 3000,
    });
    await expect(
      voidFolioItem(h.headers, h.slug, { itemId: extra.itemId, reason: 'Lançado errado' }),
    ).resolves.toBeUndefined();
    const { rows } = await owner.query('select voided_at from folio_item where id = $1', [
      extra.itemId,
    ]);
    expect(rows[0]?.voided_at).toBeInstanceOf(Date);
    await expect(
      recordDeskPayment(h.headers, h.slug, {
        reservationId,
        method: 'CASH',
        kind: 'BALANCE',
        amount: 2 * NIGHTLY + 1200 + 500,
      }),
    ).resolves.toMatchObject({ overpaid: true });
    await expect(
      refundCredit(h.headers, h.slug, {
        reservationId,
        amount: 500,
        method: 'CASH',
      }),
    ).resolves.toHaveProperty('paymentId');
    await checkOut(h.headers, h.slug, { reservationId }, { now: () => DEPARTURE });
    expect(await reservationStatus(reservationId)).toBe('CHECKED_OUT');

    await expect(
      recordDeskPayment(h.headers, h.slug, {
        reservationId,
        method: 'CASH',
        kind: 'BALANCE',
        amount: 100,
      }),
    ).rejects.toBeInstanceOf(SubscriptionSuspendedError);
    await expect(
      refundCredit(h.headers, h.slug, {
        reservationId,
        amount: 100,
        method: 'CASH',
      }),
    ).rejects.toBeInstanceOf(RefundExceedsPaidError);
  });

  it('quita pendência de uma reserva encerrada no suspenso e recusa novos pagamentos após quitar', async () => {
    const h = await hotel('susp-pending');
    const { reservationId } = await checkedIn(h);
    const { itemId } = await addFolioItem(h.headers, h.slug, {
      reservationId,
      description: 'Água',
      quantity: 1,
      unitPrice: 1200,
    });
    await checkOut(
      h.headers,
      h.slug,
      { reservationId, pendingReason: 'Acerto posterior' },
      { now: () => DEPARTURE },
    );
    await setStatus(h, 'SUSPENDED');

    const pending = async () =>
      (
        await owner.query('select pending_balance, pending_reason from reservation where id = $1', [
          reservationId,
        ])
      ).rows[0];
    expect(await pending()).toEqual({
      pending_balance: 2 * NIGHTLY + 1200,
      pending_reason: 'Acerto posterior',
    });
    const pay = (amount: number) =>
      recordDeskPayment(h.headers, h.slug, {
        reservationId,
        method: 'CASH',
        kind: 'BALANCE',
        amount,
      });
    await expect(pay(NIGHTLY)).resolves.toMatchObject({ overpaid: false });
    expect(await pending()).toMatchObject({ pending_balance: NIGHTLY + 1200 });
    await expect(pay(NIGHTLY + 1200)).resolves.toMatchObject({ overpaid: false });
    expect(await pending()).toEqual({ pending_balance: null, pending_reason: null });
    await expect(pay(100)).rejects.toBeInstanceOf(SubscriptionSuspendedError);
    await expect(
      addFolioItem(h.headers, h.slug, {
        reservationId,
        description: 'Jantar',
        quantity: 1,
        unitPrice: 3000,
      }),
    ).rejects.toBeInstanceOf(SubscriptionSuspendedError);
    await expect(
      voidFolioItem(h.headers, h.slug, {
        itemId,
        reason: 'Lançamento incorreto',
      }),
    ).rejects.toBeInstanceOf(SubscriptionSuspendedError);
  });

  it('devolve crédito de uma reserva encerrada no suspenso', async () => {
    const h = await hotel('susp-credit');
    const { reservationId, code } = await checkedIn(h);
    await recordDeskPayment(h.headers, h.slug, {
      reservationId,
      method: 'CASH',
      kind: 'BALANCE',
      amount: 2 * NIGHTLY + 500,
    });
    await checkOut(h.headers, h.slug, { reservationId }, { now: () => DEPARTURE });
    await setStatus(h, 'SUSPENDED');
    await expect(
      refundCredit(h.headers, h.slug, {
        reservationId,
        amount: 500,
        method: 'CASH',
      }),
    ).resolves.toHaveProperty('paymentId');
    expect(await getReservationFolio(h.headers, h.slug, code)).toMatchObject({
      status: 'CHECKED_OUT',
      balance: { balance: 0 },
    });
  });

  it('reserva confirmada continua legível, mas todas as escritas de acerto são recusadas', async () => {
    const h = await hotel('susp-confirmed');
    const { reservationId, code } = await createDeskReservation(
      h.headers,
      h.slug,
      deskInput(h, h.roomIds[0]!),
    );
    const charge = { reservationId, description: 'Água', quantity: 1, unitPrice: 1200 };
    const { itemId } = await addFolioItem(h.headers, h.slug, charge);
    await setStatus(h, 'SUSPENDED');

    await expect(getReservationFolio(h.headers, h.slug, code)).resolves.toBeTruthy();
    await expect(addFolioItem(h.headers, h.slug, charge)).rejects.toBeInstanceOf(
      SubscriptionSuspendedError,
    );
    await expect(
      voidFolioItem(h.headers, h.slug, {
        itemId,
        reason: 'Lançado errado',
      }),
    ).rejects.toBeInstanceOf(SubscriptionSuspendedError);
    await expect(
      recordDeskPayment(h.headers, h.slug, {
        reservationId,
        method: 'CASH',
        kind: 'BALANCE',
        amount: 100,
      }),
    ).rejects.toBeInstanceOf(SubscriptionSuspendedError);
    await expect(
      refundCredit(h.headers, h.slug, {
        reservationId,
        amount: 100,
        method: 'CASH',
      }),
    ).rejects.toBeInstanceOf(SubscriptionSuspendedError);
    await expect(
      checkOut(h.headers, h.slug, { reservationId }, { now: () => DEPARTURE }),
    ).rejects.toBeInstanceOf(SubscriptionSuspendedError);

    const items = await owner.query(
      'select id, voided_at from folio_item where reservation_id = $1',
      [reservationId],
    );
    expect(items.rows).toEqual([{ id: itemId, voided_at: null }]);
    const payments = await owner.query('select id from payment where reservation_id = $1', [
      reservationId,
    ]);
    expect(payments.rowCount).toBe(0);
    expect(await reservationStatus(reservationId)).toBe('CONFIRMED');
  });

  it('createSubscriptionCharge (billing.manage) funciona para o Dono reativar', async () => {
    const h = await hotel('susp-pay');
    await saveBillingDocument(h.headers, h.slug, { document: '11.222.333/0001-81' });
    await setStatus(h, 'SUSPENDED');
    const mp = new FakeMp({ idBase: 1_000_000_000 + Math.floor(Math.random() * 1_000_000_000) });
    const charge = await createSubscriptionCharge(
      h.headers,
      h.slug,
      { plan: 'POUSADA', billingCycle: 'MONTHLY' },
      { now: () => ARRIVAL, platform: { client: mp, accessToken: 'AT-PLATAFORMA' } },
    );
    expect(charge).toMatchObject({ status: 'PENDING', amount: 19900 });
    expect(charge.qrCode).toBeTruthy();
  });

  it('a vitrine some (null), e a página da reserva do hóspede ainda devolve dados', async () => {
    const h = await hotel('susp-site');
    const { token, code } = await createPublicReservation(h.slug, publicInput(h), ip(), {
      now: () => ARRIVAL,
    });
    await setStatus(h, 'SUSPENDED');
    expect(await resolvePublicHotel(h.slug)).toBeNull();
    expect(await getPublicBookingPage(h.slug)).toBeNull();
    const view = await getPublicReservationView(h.slug, token);
    expect(view).toMatchObject({ code, status: 'PENDING', pix: null, mpPix: null });
  });
});
