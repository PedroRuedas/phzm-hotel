import { randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

let requestHeaders = new Headers();
vi.mock('next/headers', () => ({ headers: async () => requestHeaders }));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));

import { setWhatsappOptInAction } from '@/app/(app)/[tenantSlug]/reservas/[code]/actions';
import { createPublicReservation } from '@/modules/booking/public-booking';
import { getFicha, saveFicha } from '@/modules/guests/ficha';
import { issuePrecheckinLink, submitPrecheckin } from '@/modules/guests/precheckin';
import { setWhatsappOptIn } from '@/modules/guests/whatsapp-consent';
import { createRoomType } from '@/modules/inventory/inventory';
import {
  WHATSAPP_CONSENT_VERSION,
  phoneLookupOf,
  whatsappOptInState,
} from '@/modules/messages/consent';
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
/** Antes da chegada (2034-02-10); a saída é 2034-02-12. */
const NOW = new Date('2034-02-01T15:00:00Z');
const LATER = new Date('2034-02-02T15:00:00Z');
const LATEST = new Date('2034-02-03T15:00:00Z');
const PHONE = '+5511987654321';
const WA_ID = '5511987654321';
let owner: pg.Client;
const tenants: string[] = [];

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

/** Hotel com a reserva pelo site ligada (Pix manual) e um tipo de quarto. */
async function hotel(tag: string): Promise<Hotel> {
  const suffix = `wa-${tag}-${randomUUID().slice(0, 6)}`;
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
    `insert into tenant_settings
       (tenant_id, public_booking_enabled, pix_key, pix_key_type, pix_holder_name, updated_at)
     values ($1, true, 'pix@pousada.com', 'EMAIL', 'Pousada Teste', now())`,
    [reg.tenantId],
  );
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

function stay(roomId: string, ratePlanId: string) {
  return { roomId, ratePlanId, checkIn: '2034-02-10', checkOut: '2034-02-12', adults: 1 };
}

async function deskReservation(h: Hotel, extra: { phone?: string; whatsappOptIn?: boolean } = {}) {
  const roomId = (await createRoomAsOwner(owner, h.tenantId, h.roomTypeId)).id;
  return createDeskReservation(
    h.desk,
    h.slug,
    {
      guest: { name: 'Carlos Pereira', ...(extra.phone ? { phone: extra.phone } : {}) },
      stays: [stay(roomId, h.ratePlanId)],
      ...(extra.whatsappOptIn !== undefined ? { whatsappOptIn: extra.whatsappOptIn } : {}),
    },
    { now: () => NOW },
  );
}

async function publicReservation(h: Hotel, whatsappOptIn: boolean) {
  await createRoomAsOwner(owner, h.tenantId, h.roomTypeId);
  const { code } = await createPublicReservation(
    h.slug,
    {
      guest: { name: 'Joana Lima', phone: PHONE, email: 'joana@example.com' },
      items: [
        {
          roomTypeId: h.roomTypeId,
          ratePlanId: h.ratePlanId,
          checkIn: '2034-02-10',
          checkOut: '2034-02-12',
          adults: 2,
          children: 0,
        },
      ],
      consent: true,
      whatsappOptIn,
    },
    `wa-${randomUUID()}`,
    { now: () => NOW },
  );
  return code;
}

interface GuestRow {
  id: string;
  phone_lookup: string | null;
  whatsapp_opt_in_at: Date | null;
  whatsapp_opt_in_version: string | null;
  whatsapp_opt_in_source: string | null;
  whatsapp_opt_out_at: Date | null;
}

async function primaryGuest(tenantId: string, where: { code?: string; id?: string }) {
  const { rows } = await owner.query<GuestRow>(
    `select g.id, g.phone_lookup, g.whatsapp_opt_in_at, g.whatsapp_opt_in_version,
            g.whatsapp_opt_in_source::text, g.whatsapp_opt_out_at
       from reservation r join guest g on g.id = r.guest_id
      where r.tenant_id = $1 and (r.code = $2 or r.id = $3::uuid)`,
    [tenantId, where.code ?? '', where.id ?? '00000000-0000-0000-0000-000000000000'],
  );
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

async function auditsOf(tenantId: string, action: string) {
  const { rows } = await owner.query<{
    actor_user_id: string | null;
    entity_id: string;
    metadata: Record<string, unknown>;
  }>(
    `select actor_user_id, entity_id, metadata from audit_log
      where tenant_id = $1 and action = $2 order by created_at`,
    [tenantId, action],
  );
  return rows;
}

function expectNoPhone(metadata: unknown) {
  const text = JSON.stringify(metadata);
  expect(text).not.toContain('98765');
  expect(text).not.toContain(lookupHash(WA_ID));
}

/** Ficha completa de um adulto brasileiro (o pré-check-in exige). */
const full = {
  name: 'Carlos Pereira da Silva',
  phone: PHONE,
  email: 'carlos.pereira@example.com',
  nationalityCountry: 'BR',
  residenceCountry: 'BR',
  gender: 'HOMEM',
  birthDate: '1985-03-20',
  cpf: '529.982.247-25',
  zipCode: '01310-100',
  street: 'Avenida Paulista',
  number: '1000',
  district: 'Bela Vista',
  cityCode: '3550308',
  cityName: 'São Paulo',
  state: 'SP',
  travelReason: 'LAZER_FERIAS',
  transportMode: 'AVIAO',
};

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  for (const id of tenants) await deleteTenantAsOwner(owner, id);
  await owner.query(
    `delete from rate_limit_hit where key like 'booking:%:ip:wa-%' or key like 'precheckin:%'`,
  );
  await owner.end();
  await db.$disconnect();
});

describe('whatsappOptInState e phoneLookupOf', () => {
  it('autorizado só quando a autorização é posterior a qualquer saída', () => {
    expect(whatsappOptInState({ whatsappOptInAt: null, whatsappOptOutAt: null })).toBe('NONE');
    expect(whatsappOptInState({ whatsappOptInAt: NOW, whatsappOptOutAt: null })).toBe('OPTED_IN');
    expect(whatsappOptInState({ whatsappOptInAt: NOW, whatsappOptOutAt: LATER })).toBe('OPTED_OUT');
    expect(whatsappOptInState({ whatsappOptInAt: LATER, whatsappOptOutAt: NOW })).toBe('OPTED_IN');
    // No mesmo instante, a saída vence.
    expect(whatsappOptInState({ whatsappOptInAt: NOW, whatsappOptOutAt: NOW })).toBe('OPTED_OUT');
    expect(whatsappOptInState({ whatsappOptInAt: null, whatsappOptOutAt: NOW })).toBe('OPTED_OUT');
  });

  it('o hash do telefone é o do número na forma do WhatsApp', () => {
    expect(phoneLookupOf(PHONE)).toBe(lookupHash(WA_ID));
    // O `wa_id` brasileiro sem o nono dígito cai no mesmo hash.
    expect(phoneLookupOf('551187654321')).toBe(lookupHash(WA_ID));
    expect(phoneLookupOf(null)).toBeNull();
    expect(phoneLookupOf('123')).toBeNull();
  });
});

describe('autorização na reserva pelo site', () => {
  it('com a caixa marcada: origem CHECKOUT, versão e instante, audit sem telefone', async () => {
    const h = await hotel('checkout');
    const code = await publicReservation(h, true);
    const g = await primaryGuest(h.tenantId, { code });
    expect(g.whatsapp_opt_in_source).toBe('CHECKOUT');
    expect(g.whatsapp_opt_in_version).toBe(WHATSAPP_CONSENT_VERSION);
    expect(WHATSAPP_CONSENT_VERSION).toBe('2026-12-22');
    expect(g.whatsapp_opt_in_at?.toISOString()).toBe(NOW.toISOString());
    expect(g.whatsapp_opt_out_at).toBeNull();
    expect(g.phone_lookup).toBe(lookupHash(WA_ID));

    const audits = await auditsOf(h.tenantId, 'guest.whatsapp_opt_in');
    expect(audits).toHaveLength(1);
    expect(audits[0]!.actor_user_id).toBeNull();
    expect(audits[0]!.entity_id).toBe(g.id);
    expect(audits[0]!.metadata).toEqual({ source: 'CHECKOUT' });
    expectNoPhone(audits[0]!.metadata);
  });

  it('com a caixa desmarcada: nada de autorização', async () => {
    const h = await hotel('nocheckout');
    const code = await publicReservation(h, false);
    const g = await primaryGuest(h.tenantId, { code });
    expect(g.whatsapp_opt_in_at).toBeNull();
    expect(g.whatsapp_opt_in_version).toBeNull();
    expect(g.whatsapp_opt_in_source).toBeNull();
    expect(g.whatsapp_opt_out_at).toBeNull();
    expect(await auditsOf(h.tenantId, 'guest.whatsapp_opt_in')).toHaveLength(0);
  });
});

describe('autorização no balcão', () => {
  it('reserva com telefone grava phone_lookup; com a caixa, origem DESK auditada com o ator', async () => {
    const h = await hotel('desk');
    const plain = await deskReservation(h, { phone: PHONE });
    const g1 = await primaryGuest(h.tenantId, { id: plain.reservationId });
    expect(g1.phone_lookup).toBe(lookupHash(WA_ID));
    expect(g1.whatsapp_opt_in_at).toBeNull();

    const authorized = await deskReservation(h, { phone: PHONE, whatsappOptIn: true });
    const g2 = await primaryGuest(h.tenantId, { id: authorized.reservationId });
    expect(g2.whatsapp_opt_in_source).toBe('DESK');
    expect(g2.whatsapp_opt_in_version).toBe(WHATSAPP_CONSENT_VERSION);
    expect(g2.whatsapp_opt_in_at?.toISOString()).toBe(NOW.toISOString());
    const audits = await auditsOf(h.tenantId, 'guest.whatsapp_opt_in');
    expect(audits).toHaveLength(1);
    expect(audits[0]!.actor_user_id).not.toBeNull();
    expect(audits[0]!.metadata).toEqual({ source: 'DESK' });
  });

  it('sem telefone, phone_lookup fica vazio', async () => {
    const h = await hotel('nophone');
    const r = await deskReservation(h);
    expect((await primaryGuest(h.tenantId, { id: r.reservationId })).phone_lookup).toBeNull();
  });

  it('na ficha: parar depois de autorizar dá OPTED_OUT; autorizar de novo dá OPTED_IN', async () => {
    const h = await hotel('ficha');
    const r = await deskReservation(h, { phone: PHONE });
    const { id: guestId } = await primaryGuest(h.tenantId, { id: r.reservationId });
    const target = { reservationId: r.reservationId, guestId };

    expect((await getFicha(h.desk, h.slug, r.code)).guests[0]!.whatsapp).toBe('NONE');
    expect(await setWhatsappOptIn(h.desk, h.slug, { ...target, optIn: true }, NOW)).toEqual({
      state: 'OPTED_IN',
      changed: true,
    });
    // De novo: já vale, nada grava.
    expect(await setWhatsappOptIn(h.desk, h.slug, { ...target, optIn: true }, LATER)).toEqual({
      state: 'OPTED_IN',
      changed: false,
    });
    expect((await getFicha(h.desk, h.slug, r.code)).guests[0]!.whatsapp).toBe('OPTED_IN');

    await setWhatsappOptIn(h.desk, h.slug, { ...target, optIn: false }, LATER);
    let g = await primaryGuest(h.tenantId, { id: r.reservationId });
    expect(g.whatsapp_opt_out_at?.toISOString()).toBe(LATER.toISOString());
    expect(
      whatsappOptInState({
        whatsappOptInAt: g.whatsapp_opt_in_at,
        whatsappOptOutAt: g.whatsapp_opt_out_at,
      }),
    ).toBe('OPTED_OUT');
    expect((await getFicha(h.desk, h.slug, r.code)).guests[0]!.whatsapp).toBe('OPTED_OUT');

    await setWhatsappOptIn(h.desk, h.slug, { ...target, optIn: true }, LATEST);
    g = await primaryGuest(h.tenantId, { id: r.reservationId });
    expect(g.whatsapp_opt_in_at?.toISOString()).toBe(LATEST.toISOString());
    expect(g.whatsapp_opt_in_source).toBe('DESK');
    expect(g.whatsapp_opt_out_at).toBeNull();
    expect((await getFicha(h.desk, h.slug, r.code)).guests[0]!.whatsapp).toBe('OPTED_IN');

    const optIns = await auditsOf(h.tenantId, 'guest.whatsapp_opt_in');
    const optOuts = await auditsOf(h.tenantId, 'guest.whatsapp_opt_out');
    expect(optIns.map((a) => a.metadata)).toEqual([{ source: 'DESK' }, { source: 'DESK' }]);
    expect(optOuts.map((a) => a.metadata)).toEqual([{ guestId }]);
    for (const a of [...optIns, ...optOuts]) expectNoPhone(a.metadata);
  });

  it('a ficha grava phone_lookup quando o telefone muda', async () => {
    const h = await hotel('fichaphone');
    const r = await deskReservation(h);
    const { id: guestId } = await primaryGuest(h.tenantId, { id: r.reservationId });
    await saveFicha(h.desk, h.slug, {
      reservationId: r.reservationId,
      guestId,
      data: { name: 'Carlos Pereira', phone: '+5521998887766' },
    });
    expect((await primaryGuest(h.tenantId, { id: r.reservationId })).phone_lookup).toBe(
      lookupHash('5521998887766'),
    );
    await saveFicha(h.desk, h.slug, {
      reservationId: r.reservationId,
      guestId,
      data: { name: 'Carlos Pereira', phone: null },
    });
    expect((await primaryGuest(h.tenantId, { id: r.reservationId })).phone_lookup).toBeNull();
  });

  it('hóspede de outra reserva: 404; a limpeza é recusada', async () => {
    const h = await hotel('perm');
    const a = await deskReservation(h, { phone: PHONE });
    const b = await deskReservation(h, { phone: PHONE });
    const { id: guestOfB } = await primaryGuest(h.tenantId, { id: b.reservationId });
    await expect(
      setWhatsappOptIn(h.desk, h.slug, {
        reservationId: a.reservationId,
        guestId: guestOfB,
        optIn: true,
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      setWhatsappOptIn(h.cleaning, h.slug, {
        reservationId: b.reservationId,
        guestId: guestOfB,
        optIn: true,
      }),
    ).rejects.toBeInstanceOf(ForbiddenError);

    requestHeaders = h.cleaning;
    const form = new FormData();
    form.set('reservationId', b.reservationId);
    form.set('guestId', guestOfB);
    form.set('optIn', 'true');
    const result = await setWhatsappOptInAction(h.slug, null, form);
    expect(result.ok).toBe(false);
    const g = await primaryGuest(h.tenantId, { id: b.reservationId });
    expect(g.whatsapp_opt_in_at).toBeNull();
    expect(await auditsOf(h.tenantId, 'guest.whatsapp_opt_in')).toHaveLength(0);
  });
});

describe('autorização no pré-check-in', () => {
  it('a caixa marcada grava origem PRECHECKIN no principal e no pré-check-in', async () => {
    const h = await hotel('precheckin');
    const r = await deskReservation(h);
    const link = await issuePrecheckinLink(h.desk, h.slug, { reservationId: r.reservationId }, NOW);
    const token = /\/pre-checkin\/([^/?#]+)$/.exec(link.url)![1]!;
    await submitPrecheckin(
      token,
      { consent: true, whatsappOptIn: true, guests: [{ slot: 0, data: full }] },
      `wa-${randomUUID()}`,
      NOW,
    );
    const g = await primaryGuest(h.tenantId, { id: r.reservationId });
    expect(g.whatsapp_opt_in_source).toBe('PRECHECKIN');
    expect(g.whatsapp_opt_in_version).toBe(WHATSAPP_CONSENT_VERSION);
    expect(g.phone_lookup).toBe(lookupHash(WA_ID));
    const { rows } = await owner.query<{ whatsapp_opt_in: boolean | null }>(
      'select whatsapp_opt_in from pre_checkin where reservation_id = $1',
      [r.reservationId],
    );
    expect(rows[0]!.whatsapp_opt_in).toBe(true);
    const audits = await auditsOf(h.tenantId, 'guest.whatsapp_opt_in');
    expect(audits.map((a) => a.metadata)).toEqual([{ source: 'PRECHECKIN' }]);
    expectNoPhone(audits[0]!.metadata);
    const submitted = await auditsOf(h.tenantId, 'guest.precheckin_submitted');
    expectNoPhone(submitted[0]!.metadata);
  });

  it('desmarcada não tira a autorização anterior', async () => {
    const h = await hotel('precheckin-off');
    const r = await deskReservation(h, { phone: PHONE, whatsappOptIn: true });
    const link = await issuePrecheckinLink(h.desk, h.slug, { reservationId: r.reservationId }, NOW);
    const token = /\/pre-checkin\/([^/?#]+)$/.exec(link.url)![1]!;
    await submitPrecheckin(
      token,
      { consent: true, guests: [{ slot: 0, data: full }] },
      `wa-${randomUUID()}`,
      LATER,
    );
    const g = await primaryGuest(h.tenantId, { id: r.reservationId });
    expect(g.whatsapp_opt_in_source).toBe('DESK');
    expect(g.whatsapp_opt_out_at).toBeNull();
    const { rows } = await owner.query<{ whatsapp_opt_in: boolean | null }>(
      'select whatsapp_opt_in from pre_checkin where reservation_id = $1',
      [r.reservationId],
    );
    expect(rows[0]!.whatsapp_opt_in).toBe(false);
  });
});
