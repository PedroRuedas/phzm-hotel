import { randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { getPublicReservationView } from '@/modules/booking/public-reservation-view';
import { createRoomType } from '@/modules/inventory/inventory';
import { FakeMp } from '@/modules/payments/mp/fake-client';
import { setMpClientForTests } from '@/modules/payments/mp/get-client';
import { createPaymentLink } from '@/modules/payments/payment-link';
import { createDeskReservation } from '@/modules/reservations/desk';
import { getReservationFolio } from '@/modules/reservations/folio';
import { InvalidTransitionError } from '@/modules/reservations/shared';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { ForbiddenError, NotFoundError } from '@/server/auth/errors';
import { db } from '@/server/db/client';
import { sealSecret } from '@/server/security/secrets';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner } from '../setup/factories';

const slug = `link-balcao-${randomUUID().slice(0, 8)}`;
const password = 'senha-super-segura';
const hotelName = 'Pousada do Mar';
let owner: pg.Client;
let tenantId: string;
let staff: Headers;
let housekeeping: Headers;
let roomTypeId: string;
let ratePlanId: string;

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
  const email = `${slug}@example.com`;
  ({ tenantId } = await registerHotel({
    acceptTerms: true,
    ownerName: 'Rita Moura',
    email,
    password,
    hotelName,
    slug,
  }));
  staff = await signInHeaders(email, password);
  const type = await createRoomType(staff, slug, {
    name: 'Standard',
    baseOccupancy: 2,
    maxOccupancy: 3,
    basePrice: 25000,
  });
  roomTypeId = type.id;
  const { rows } = await owner.query<{ id: string }>(
    'select id from rate_plan where room_type_id = $1',
    [roomTypeId],
  );
  ratePlanId = rows[0]!.id;
  const houseEmail = `${slug}-governanca@example.com`;
  const { user } = await getAuth().api.signUpEmail({
    body: { name: 'Governança', email: houseEmail, password },
  });
  await owner.query(
    `insert into member (id, organization_id, user_id, role, created_at)
     values (gen_random_uuid(), $1, $2, 'housekeeping', now())`,
    [tenantId, user.id],
  );
  housekeeping = await signInHeaders(houseEmail, password);
});

afterAll(async () => {
  await owner?.end();
  await db.$disconnect();
});

async function book(guest: string, phone?: string, awaitDeposit = true) {
  const { id: roomId } = await createRoomAsOwner(owner, tenantId, roomTypeId);
  return createDeskReservation(
    staff,
    slug,
    {
      guest: { name: guest, phone },
      stays: [{ roomId, ratePlanId, checkIn: '2034-02-10', checkOut: '2034-02-12', adults: 2 }],
      awaitDeposit,
    },
    { now: () => new Date('2034-01-05T15:30:00Z') },
  );
}

it('gera token público na reserva pendente, monta o WhatsApp e registra audit sem segredos', async () => {
  const { reservationId, code } = await book('João da Silva', '+5511987654321');
  vi.stubEnv('APP_URL', 'https://hotel.example.com/');
  try {
    const before = await getReservationFolio(staff, slug, code);
    expect(before).toMatchObject({ canCreatePaymentLink: true, paymentLink: null });

    const link = await createPaymentLink(staff, slug, { reservationId });
    const url = new URL(link.url);
    const token = url.pathname.split('/').at(-1)!;
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(link.url).toBe(`https://hotel.example.com/reservar/${slug}/r/${token}`);
    await expect(getPublicReservationView(slug, token)).resolves.toMatchObject({
      code,
      status: 'PENDING',
      mpPix: null,
    });

    const whatsapp = new URL(link.whatsappUrl!);
    expect(whatsapp.origin + whatsapp.pathname).toBe('https://wa.me/5511987654321');
    const message = whatsapp.searchParams.get('text');
    expect(message).toContain(link.url);
    expect(message).toContain(code);
    expect(message).toContain(hotelName);

    await expect(getReservationFolio(staff, slug, code)).resolves.toMatchObject({
      publicToken: token,
      paymentLink: link,
    });
    const { rows } = await owner.query(
      `select metadata from audit_log where tenant_id = $1 and entity_id = $2
        and action = 'reservation.payment_link_created'`,
      [tenantId, reservationId],
    );
    expect(rows).toEqual([
      { metadata: { reservationId, code, createdNewToken: true, hasWhatsapp: true } },
    ]);
  } finally {
    vi.unstubAllEnvs();
  }
});

it('reutiliza o mesmo token, inclusive em chamadas concorrentes, e omite WhatsApp sem telefone', async () => {
  const { reservationId } = await book('Lia Souza');
  const issue = () => createPaymentLink(staff, slug, { reservationId });
  const [first, second] = await Promise.all([issue(), issue()]);
  expect(first.whatsappUrl).toBeNull();
  expect(second).toEqual(first);
  await expect(issue()).resolves.toEqual(first);
  const { rows } = await owner.query(
    `select metadata->'createdNewToken' as created from audit_log
      where tenant_id = $1 and entity_id = $2 and action = 'reservation.payment_link_created'`,
    [tenantId, reservationId],
  );
  expect(rows.filter((row) => row.created)).toHaveLength(1);
  expect(rows).toHaveLength(3);
});

it('recusa uma reserva confirmada', async () => {
  const { reservationId } = await book('Ana Rocha', undefined, false);
  await expect(createPaymentLink(staff, slug, { reservationId })).rejects.toBeInstanceOf(
    InvalidTransitionError,
  );
});

it('recusa a governança', async () => {
  const { reservationId } = await book('Bia Lopes');
  await expect(createPaymentLink(housekeeping, slug, { reservationId })).rejects.toBeInstanceOf(
    ForbiddenError,
  );
});

it('recusa uma reserva inexistente', async () => {
  await expect(
    createPaymentLink(staff, slug, { reservationId: randomUUID() }),
  ).rejects.toBeInstanceOf(NotFoundError);
});

it('com Mercado Pago, deixa o Pix para depois que o hóspede informar CPF e e-mail', async () => {
  const { reservationId } = await book('Eva Dias');
  const mp = new FakeMp();
  vi.stubEnv('PAYMENTS_ENCRYPTION_KEY', randomBytes(32).toString('base64'));
  setMpClientForTests(mp);
  try {
    await owner.query(
      `insert into mp_connection (tenant_id, mp_user_id, live_mode, access_token_enc,
                                  expires_at, status, connected_by_user_id, updated_at)
       values ($1, '900100', false, $2, now() + interval '1 day', 'CONNECTED', 'teste', now())`,
      [tenantId, sealSecret('acesso-falso')],
    );
    const { url } = await createPaymentLink(staff, slug, { reservationId });
    const token = new URL(url).pathname.split('/').at(-1)!;
    await expect(getPublicReservationView(slug, token)).resolves.toMatchObject({
      paymentMode: 'MP',
      pixState: 'NEEDS_PAYER',
      needsEmail: true,
      mpPix: null,
    });
    const payments = await owner.query(
      "select id from payment where tenant_id = $1 and reservation_id = $2 and method = 'PIX_MP'",
      [tenantId, reservationId],
    );
    expect(payments.rows).toEqual([]);
    expect(mp.calls).toEqual([]);
  } finally {
    setMpClientForTests(null);
    vi.unstubAllEnvs();
  }
});
