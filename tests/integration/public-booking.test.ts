import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ZodError } from 'zod';

import type { LocalDate } from '@/lib/dates';
import { SubscriptionRestrictedError } from '@/modules/billing/gates';
import { CONSENT_VERSION } from '@/modules/booking/consent';
import {
  PublicPlanError,
  createPublicReservation,
  type PublicReservationInput,
} from '@/modules/booking/public-booking';
import { resolvePublicHotel, searchAvailability } from '@/modules/booking/public-search';
import { createRoomType } from '@/modules/inventory/inventory';
import { InvalidStayError, quoteStay } from '@/modules/rates/quote';
import {
  CANCELLATION_TEMPLATES,
  createPriceRule,
  createRatePlan,
  getPricingContext,
} from '@/modules/rates/rates';
import { createDeskReservation } from '@/modules/reservations/desk';
import { RoomUnavailableError } from '@/modules/reservations/occupancy';
import { MinStayError } from '@/modules/reservations/shared';
import { depositFor } from '@/modules/settings/deposit';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { NotFoundError } from '@/server/auth/errors';
import { db } from '@/server/db/client';
import { withTenant } from '@/server/db/tenant';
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
  standard: { id: string; planId: string };
  suite: { id: string; planId: string };
}

/** IP único por chamada de teste: o banco (e a tabela de limites) é compartilhado. */
function ip(): string {
  return `teste-${randomUUID()}`;
}

async function defaultPlan(roomTypeId: string): Promise<string> {
  const { rows } = await owner.query<{ id: string }>(
    'select id from rate_plan where room_type_id = $1',
    [roomTypeId],
  );
  return rows[0]!.id;
}

/**
 * Hotel com a reserva pelo site ligada: Standard (2 adultos, até 3) e Suíte (o hóspede
 * escolhe a unidade, até 2). Quartos ficam por conta de cada teste.
 */
async function hotel(tag: string, settings: Record<string, unknown> = {}): Promise<Hotel> {
  const suffix = `pub-${tag}-${randomUUID().slice(0, 6)}`;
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
  const headers = await signInHeaders(email, PASSWORD);
  const standard = await createRoomType(headers, slug, {
    name: 'Standard',
    description: 'Cama de casal e varanda.',
    photos: ['https://example.com/standard.jpg'],
    baseOccupancy: 2,
    maxOccupancy: 3,
    basePrice: 25000,
    extraAdultPrice: 5000,
  });
  const suite = await createRoomType(headers, slug, {
    name: 'Suíte',
    baseOccupancy: 2,
    maxOccupancy: 2,
    basePrice: 40000,
    guestPicksUnit: true,
  });
  const row = {
    public_booking_enabled: true,
    pix_key: 'pix@pousada.com',
    pix_key_type: 'EMAIL',
    pix_holder_name: 'Pousada Teste',
    ...settings,
  };
  const cols = Object.keys(row);
  await owner.query(
    `insert into tenant_settings (tenant_id, ${cols.join(', ')}, updated_at)
     values ($1, ${cols.map((_, i) => `$${i + 2}`).join(', ')}, now())`,
    [reg.tenantId, ...Object.values(row)],
  );
  return {
    tenantId: reg.tenantId,
    slug,
    headers,
    standard: { id: standard.id, planId: await defaultPlan(standard.id) },
    suite: { id: suite.id, planId: await defaultPlan(suite.id) },
  };
}

async function room(h: Hotel, roomTypeId: string, name: string, sortOrder = 0, active = true) {
  return (await createRoomAsOwner(owner, h.tenantId, roomTypeId, { name, sortOrder, active })).id;
}

async function quote(h: Hotel, roomTypeId: string, ratePlanId: string, adults = 2) {
  return withTenant(h.tenantId, async (tx) => {
    const ctx = await getPricingContext(tx, {
      tenantId: h.tenantId,
      roomTypeId,
      ratePlanId,
      checkIn: CHECK_IN,
      checkOut: CHECK_OUT,
    });
    return quoteStay({ ...ctx, checkIn: CHECK_IN, checkOut: CHECK_OUT, adults, children: 0 });
  });
}

function item(roomTypeId: string, ratePlanId: string, extra: Record<string, unknown> = {}) {
  return {
    roomTypeId,
    ratePlanId,
    checkIn: CHECK_IN,
    checkOut: CHECK_OUT,
    adults: 2,
    children: 0,
    ...extra,
  };
}

function input(items: ReturnType<typeof item>[]): PublicReservationInput {
  return {
    guest: { name: 'Joana Lima', phone: '+5511987654321', email: 'joana@example.com' },
    items,
    consent: true,
  } as PublicReservationInput;
}

async function counts(tenantId: string) {
  const one = async (table: string) =>
    Number(
      (await owner.query(`select count(*) n from ${table} where tenant_id = $1`, [tenantId]))
        .rows[0].n,
    );
  return {
    reservation: await one('reservation'),
    stay: await one('stay'),
    guest: await one('guest'),
    room_occupancy: await one('room_occupancy'),
  };
}

async function staysOf(code: string, tenantId: string) {
  const { rows } = await owner.query<{ room_id: string }>(
    `select s.room_id from stay s join reservation r on r.id = s.reservation_id
      where r.code = $1 and r.tenant_id = $2 order by s.check_in, s.id`,
    [code, tenantId],
  );
  return rows.map((r) => r.room_id);
}

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  await owner.end();
  await db.$disconnect();
});

describe('resolvePublicHotel', () => {
  it('devolve nome, marca e só as configurações públicas', async () => {
    const h = await hotel('resolve', { whatsapp_contact: '+5511999990000', desk_hold_hours: 6 });
    const resolved = await resolvePublicHotel(h.slug);
    expect(resolved).not.toBeNull();
    expect(resolved!.tenantId).toBe(h.tenantId);
    expect(resolved!.name).toMatch(/^Hotel pub-resolve/);
    expect(resolved!.brand).toBeNull();
    // Sem conta do Mercado Pago conectada: o hóspede paga pela chave manual.
    expect(resolved!.paymentMode).toBe('MANUAL');
    expect(resolved!.settings).toEqual({
      depositType: 'PCT',
      depositValue: 30,
      siteHoldMinutes: 30,
      pixKey: 'pix@pousada.com',
      pixKeyType: 'EMAIL',
      pixHolderName: 'Pousada Teste',
      whatsappContact: '+5511999990000',
      addressLine: null,
      publicDescription: null,
    });
  });

  it('o mesmo null para formato inválido, slug inexistente, desligado, sem chave ou sem tipo', async () => {
    const off = await hotel('desligado', { public_booking_enabled: false });
    const noKey = await hotel('semchave', { pix_key: null, pix_key_type: null });
    const noType = await hotel('semtipo', { pix_key_type: null });
    for (const slug of [
      'Nao Vale!',
      `nao-existe-${randomUUID()}`,
      off.slug,
      noKey.slug,
      noType.slug,
    ]) {
      expect(await resolvePublicHotel(slug), slug).toBeNull();
    }
  });
});

describe('hotel suspenso ou restrito', () => {
  it('suspenso: resolve, busca e reserva dão null e NotFoundError (o mesmo de hotel inexistente)', async () => {
    const h = await hotel('status-suspended');
    await room(h, h.standard.id, 'S1');
    await owner.query(`update tenant set status = 'SUSPENDED' where id = $1`, [h.tenantId]);
    expect(await resolvePublicHotel(h.slug)).toBeNull();
    await expect(
      searchAvailability(
        h.slug,
        { checkIn: CHECK_IN, checkOut: CHECK_OUT, adults: 2, children: 0 },
        ip(),
        { now: () => NOW },
      ),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      createPublicReservation(h.slug, input([item(h.standard.id, h.standard.planId)]), ip(), {
        now: () => NOW,
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect((await counts(h.tenantId)).reservation).toBe(0);
  });

  it('restrito: a vitrine fica no ar sem vender (bookable false; busca e reserva recusam)', async () => {
    const h = await hotel('status-restricted');
    await room(h, h.standard.id, 'S1');
    await owner.query(`update tenant set status = 'RESTRICTED' where id = $1`, [h.tenantId]);
    expect(await resolvePublicHotel(h.slug)).toMatchObject({ bookable: false });
    await expect(
      searchAvailability(
        h.slug,
        { checkIn: CHECK_IN, checkOut: CHECK_OUT, adults: 2, children: 0 },
        ip(),
        { now: () => NOW },
      ),
    ).rejects.toBeInstanceOf(SubscriptionRestrictedError);
    await expect(
      createPublicReservation(h.slug, input([item(h.standard.id, h.standard.planId)]), ip(), {
        now: () => NOW,
      }),
    ).rejects.toBeInstanceOf(SubscriptionRestrictedError);
    expect((await counts(h.tenantId)).reservation).toBe(0);
  });

  it('em teste (TRIAL), ativo e em atraso continuam vendendo', async () => {
    for (const status of ['TRIAL', 'ACTIVE', 'PAST_DUE']) {
      const h = await hotel(`status-ok-${status.toLowerCase().replace('_', '-')}`);
      await owner.query('update tenant set status = $1::tenant_status where id = $2', [
        status,
        h.tenantId,
      ]);
      expect(await resolvePublicHotel(h.slug), status).toMatchObject({ bookable: true });
    }
  });
});

describe('searchAvailability', () => {
  it('tipos com unidade livre, preço igual ao quoteStay, sem plano interno nem quarto inativo', async () => {
    const h = await hotel('busca');
    const s1 = await room(h, h.standard.id, 'S1', 0);
    await room(h, h.standard.id, 'S2', 1);
    await room(h, h.standard.id, 'S3 inativo', 2, false);
    const u1 = await room(h, h.suite.id, 'U1', 0);
    const u2 = await room(h, h.suite.id, 'U2', 1);
    await createRatePlan(h.headers, h.slug, {
      roomTypeId: h.standard.id,
      name: 'Interno',
      discountPct: 50,
      cancellationPolicy: CANCELLATION_TEMPLATES.MODERATE,
      publicVisible: false,
    });
    await createRatePlan(h.headers, h.slug, {
      roomTypeId: h.standard.id,
      name: 'Desativado',
      cancellationPolicy: CANCELLATION_TEMPLATES.MODERATE,
      active: false,
    });
    // S1 ocupado nas datas: sobra S2 (S3 está inativo).
    await createDeskReservation(h.headers, h.slug, {
      guest: { name: 'Outro hóspede' },
      stays: [
        {
          roomId: s1,
          ratePlanId: h.standard.planId,
          checkIn: CHECK_IN,
          checkOut: CHECK_OUT,
          adults: 1,
        },
      ],
    });

    const result = await searchAvailability(
      h.slug,
      { checkIn: CHECK_IN, checkOut: CHECK_OUT, adults: 2, children: 0 },
      ip(),
    );
    const byName = new Map(result.roomTypes.map((t) => [t.name, t]));
    expect([...byName.keys()].sort()).toEqual(['Standard', 'Suíte']);

    const standard = byName.get('Standard')!;
    const expected = await quote(h, h.standard.id, h.standard.planId);
    expect(standard).toMatchObject({
      roomTypeId: h.standard.id,
      description: 'Cama de casal e varanda.',
      photos: ['https://example.com/standard.jpg'],
      available: 1,
      guestPicksUnit: false,
    });
    expect(standard.units).toBeUndefined();
    expect(standard.plans).toEqual([
      {
        ratePlanId: h.standard.planId,
        name: 'Tarifa padrão',
        total: expected.total,
        nights: 2,
        minStay: 1,
        minStayViolated: false,
        policy: CANCELLATION_TEMPLATES.FLEXIBLE,
      },
    ]);

    const suite = byName.get('Suíte')!;
    expect(suite.available).toBe(2);
    expect(suite.units).toEqual([
      { roomId: u1, name: 'U1' },
      { roomId: u2, name: 'U2' },
    ]);
    expect(suite.plans[0]!.total).toBe((await quote(h, h.suite.id, h.suite.planId)).total);
  });

  it('ocupação acima do máximo tira o tipo da lista', async () => {
    const h = await hotel('lotacao');
    await room(h, h.standard.id, 'S1');
    await room(h, h.suite.id, 'U1');
    const result = await searchAvailability(
      h.slug,
      { checkIn: CHECK_IN, checkOut: CHECK_OUT, adults: 3, children: 0 },
      ip(),
    );
    expect(result.roomTypes.map((t) => t.name)).toEqual(['Standard']);
  });

  it('sinaliza a estadia mínima', async () => {
    const h = await hotel('minimo');
    await room(h, h.standard.id, 'S1');
    await createPriceRule(h.headers, h.slug, {
      roomTypeId: h.standard.id,
      kind: 'DATE_OVERRIDE',
      name: 'Carnaval',
      startDate: CHECK_IN,
      endDate: '2034-02-14',
      amount: 60000,
      minStay: 3,
    });
    const result = await searchAvailability(
      h.slug,
      { checkIn: CHECK_IN, checkOut: CHECK_OUT, adults: 2, children: 0 },
      ip(),
    );
    const [standard] = result.roomTypes;
    expect(standard!.plans[0]).toMatchObject({ minStay: 3, minStayViolated: true });
  });

  it('hotel desligado: null e a busca dá NotFoundError (404)', async () => {
    const h = await hotel('busca-off', { public_booking_enabled: false });
    await room(h, h.standard.id, 'S1');
    expect(await resolvePublicHotel(h.slug)).toBeNull();
    await expect(
      searchAvailability(
        h.slug,
        { checkIn: CHECK_IN, checkOut: CHECK_OUT, adults: 2, children: 0 },
        ip(),
      ),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('61ª busca do mesmo IP no minuto: RateLimitedError', async () => {
    const h = await hotel('busca-limite');
    const addr = ip();
    await owner.query(
      `insert into rate_limit_hit (key, hit_at) select $1, now() from generate_series(1, 60)`,
      [`booking:search:ip:${addr}`],
    );
    await expect(
      searchAvailability(
        h.slug,
        { checkIn: CHECK_IN, checkOut: CHECK_OUT, adults: 2, children: 0 },
        addr,
      ),
    ).rejects.toBeInstanceOf(RateLimitedError);
  });
});

describe('createPublicReservation', () => {
  it('PENDING com prazo do site, sinal pela política, token de 43 caracteres e consentimento', async () => {
    const h = await hotel('cria', { site_hold_minutes: 45, deposit_value: 25 });
    await room(h, h.standard.id, 'S1');
    const expected = await quote(h, h.standard.id, h.standard.planId);

    const { token, code } = await createPublicReservation(
      h.slug,
      input([item(h.standard.id, h.standard.planId)]),
      ip(),
      { now: () => NOW },
    );
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(code).toMatch(/^[A-Z0-9]{6}$/);

    const { rows } = await owner.query(
      `select r.status::text as status, r.channel::text as channel, r.hold_expires_at, r.total,
              r.deposit_amount, r.public_token, r.consent_version, r.consent_at,
              r.created_by_user_id, g.name, g.phone, g.email,
              g.consent_version as guest_consent_version, g.consent_at as guest_consent_at
         from reservation r join guest g on g.id = r.guest_id
        where r.code = $1 and r.tenant_id = $2`,
      [code, h.tenantId],
    );
    expect(rows[0]).toEqual({
      status: 'PENDING',
      channel: 'DIRECT',
      hold_expires_at: new Date('2034-01-05T16:15:00.000Z'),
      total: expected.total,
      deposit_amount: depositFor(expected.total, { type: 'PCT', value: 25 }),
      public_token: token,
      consent_version: CONSENT_VERSION,
      consent_at: NOW,
      created_by_user_id: null,
      name: 'Joana Lima',
      phone: '+5511987654321',
      email: 'joana@example.com',
      guest_consent_version: CONSENT_VERSION,
      guest_consent_at: NOW,
    });
    const occ = await owner.query(
      `select o.active from room_occupancy o join stay s on s.id = o.stay_id
         join reservation r on r.id = s.reservation_id where r.code = $1 and r.tenant_id = $2`,
      [code, h.tenantId],
    );
    expect(occ.rows).toEqual([{ active: true }]);

    const audit = await owner.query(
      `select actor_user_id, metadata from audit_log
        where tenant_id = $1 and action = 'reservation.created'`,
      [h.tenantId],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0].actor_user_id).toBeNull();
    expect(audit.rows[0].metadata).toMatchObject({
      code,
      channel: 'DIRECT',
      total: expected.total,
    });
  });

  it('usa o generateToken injetado', async () => {
    const h = await hotel('token');
    await room(h, h.standard.id, 'S1');
    const fixed = 'A'.repeat(43);
    const { token } = await createPublicReservation(
      h.slug,
      input([item(h.standard.id, h.standard.planId)]),
      ip(),
      { now: () => NOW, generateToken: () => fixed },
    );
    expect(token).toBe(fixed);
  });

  it('carrinho de 2 tipos: unidades distintas, na ordem dos quartos', async () => {
    const h = await hotel('carrinho');
    const s2 = await room(h, h.standard.id, 'S2', 1);
    const s1 = await room(h, h.standard.id, 'S1', 0);
    const u1 = await room(h, h.suite.id, 'U1');
    const { code } = await createPublicReservation(
      h.slug,
      input([
        item(h.standard.id, h.standard.planId),
        item(h.standard.id, h.standard.planId),
        item(h.suite.id, h.suite.planId),
      ]),
      ip(),
      { now: () => NOW },
    );
    const rooms = await staysOf(code, h.tenantId);
    expect(new Set(rooms).size).toBe(3);
    expect([...rooms].sort()).toEqual([s1, s2, u1].sort());
  });

  it('guestPicksUnit respeita a unidade escolhida; tomada dá RoomUnavailableError', async () => {
    const h = await hotel('escolhe');
    await room(h, h.suite.id, 'U1', 0);
    const u2 = await room(h, h.suite.id, 'U2', 1);
    const picked = await createPublicReservation(
      h.slug,
      input([item(h.suite.id, h.suite.planId, { roomId: u2 })]),
      ip(),
      { now: () => NOW },
    );
    expect(await staysOf(picked.code, h.tenantId)).toEqual([u2]);

    const before = await counts(h.tenantId);
    await expect(
      createPublicReservation(
        h.slug,
        input([item(h.suite.id, h.suite.planId, { roomId: u2 })]),
        ip(),
        { now: () => NOW },
      ),
    ).rejects.toBeInstanceOf(RoomUnavailableError);
    expect(await counts(h.tenantId)).toEqual(before);
  });

  it('guestPicksUnit: unidade de outro tipo é recusada, sem gravar nada', async () => {
    const h = await hotel('outro-tipo');
    await room(h, h.suite.id, 'U1', 0);
    const s1 = await room(h, h.standard.id, 'S1', 0);
    const before = await counts(h.tenantId);
    await expect(
      createPublicReservation(
        h.slug,
        input([item(h.suite.id, h.suite.planId, { roomId: s1 })]),
        ip(),
        { now: () => NOW },
      ),
    ).rejects.toBeInstanceOf(RoomUnavailableError);
    expect(await counts(h.tenantId)).toEqual(before);
  });

  it('tipo sem guestPicksUnit ignora o roomId e pega o primeiro livre', async () => {
    const h = await hotel('ignora');
    const s1 = await room(h, h.standard.id, 'S1', 0);
    const s2 = await room(h, h.standard.id, 'S2', 1);
    const { code } = await createPublicReservation(
      h.slug,
      input([item(h.standard.id, h.standard.planId, { roomId: s2 })]),
      ip(),
      { now: () => NOW },
    );
    expect(await staysOf(code, h.tenantId)).toEqual([s1]);
  });

  it('Review Focus 2: plano não público, desativado ou de outro tipo dá PublicPlanError', async () => {
    const h = await hotel('plano');
    await room(h, h.standard.id, 'S1');
    await room(h, h.suite.id, 'U1');
    const hidden = await createRatePlan(h.headers, h.slug, {
      roomTypeId: h.standard.id,
      name: 'Interno',
      discountPct: 90,
      cancellationPolicy: CANCELLATION_TEMPLATES.FLEXIBLE,
      publicVisible: false,
    });
    const inactive = await createRatePlan(h.headers, h.slug, {
      roomTypeId: h.standard.id,
      name: 'Velho',
      discountPct: 90,
      cancellationPolicy: CANCELLATION_TEMPLATES.FLEXIBLE,
      active: false,
    });
    const before = await counts(h.tenantId);
    for (const planId of [hidden.id, inactive.id, h.suite.planId, randomUUID()]) {
      await expect(
        createPublicReservation(h.slug, input([item(h.standard.id, planId)]), ip(), {
          now: () => NOW,
        }),
        planId,
      ).rejects.toBeInstanceOf(PublicPlanError);
    }
    expect(await counts(h.tenantId)).toEqual(before);
  });

  it('Review Focus 2: preço vindo do cliente é ignorado e o total é recalculado', async () => {
    const h = await hotel('preco');
    await room(h, h.standard.id, 'S1');
    const expected = await quote(h, h.standard.id, h.standard.planId);
    const raw = {
      ...input([item(h.standard.id, h.standard.planId, { total: 1, price: 1, discountPct: 100 })]),
      total: 1,
      depositAmount: 0,
    } as unknown as PublicReservationInput;
    const { code } = await createPublicReservation(h.slug, raw, ip(), { now: () => NOW });
    const { rows } = await owner.query(
      'select total, deposit_amount from reservation where code = $1 and tenant_id = $2',
      [code, h.tenantId],
    );
    expect(rows[0]).toEqual({
      total: expected.total,
      deposit_amount: depositFor(expected.total, { type: 'PCT', value: 30 }),
    });
  });

  it('recusa sem consentimento, sem telefone E.164, sem e-mail e com mais de 5 quartos', async () => {
    const h = await hotel('valida');
    await room(h, h.standard.id, 'S1');
    const base = input([item(h.standard.id, h.standard.planId)]);
    const bad = [
      { ...base, consent: false },
      { ...base, guest: { ...base.guest, phone: '11987654321' } },
      { ...base, guest: { name: 'Joana', phone: '+5511987654321' } },
      { ...base, items: Array.from({ length: 6 }, () => item(h.standard.id, h.standard.planId)) },
    ];
    for (const raw of bad) {
      await expect(
        createPublicReservation(h.slug, raw as PublicReservationInput, ip(), { now: () => NOW }),
      ).rejects.toBeInstanceOf(ZodError);
    }
    expect((await counts(h.tenantId)).reservation).toBe(0);
  });

  it('hotel desligado: NotFoundError, nada gravado', async () => {
    const h = await hotel('cria-off', { public_booking_enabled: false });
    await room(h, h.standard.id, 'S1');
    await expect(
      createPublicReservation(h.slug, input([item(h.standard.id, h.standard.planId)]), ip(), {
        now: () => NOW,
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect((await counts(h.tenantId)).reservation).toBe(0);
  });

  it('Review Focus 1: 3 pelo site e 1 no balcão pelo último quarto, só 1 consegue', async () => {
    const h = await hotel('corrida');
    const last = await room(h, h.standard.id, 'Último');
    const site = () =>
      createPublicReservation(h.slug, input([item(h.standard.id, h.standard.planId)]), ip(), {
        now: () => NOW,
      });
    const desk = () =>
      createDeskReservation(h.headers, h.slug, {
        guest: { name: 'Hóspede do balcão' },
        stays: [
          {
            roomId: last,
            ratePlanId: h.standard.planId,
            checkIn: CHECK_IN,
            checkOut: CHECK_OUT,
            adults: 2,
          },
        ],
      });
    const results = await Promise.allSettled([site(), site(), desk(), site()]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(failed).toHaveLength(3);
    for (const f of failed) {
      expect(f.reason).toBeInstanceOf(RoomUnavailableError);
      expect((f.reason as Error).message).toBe('Quarto ocupado nessas datas.');
    }
    expect(await counts(h.tenantId)).toEqual({
      reservation: 1,
      stay: 1,
      guest: 1,
      room_occupancy: 1,
    });
  });

  it('6º pedido do mesmo IP na hora: RateLimitedError, nada gravado', async () => {
    const h = await hotel('limite-ip');
    await room(h, h.standard.id, 'S1');
    const addr = ip();
    for (let i = 0; i < 5; i++) {
      const day = String(10 + i * 2).padStart(2, '0');
      const next = String(11 + i * 2).padStart(2, '0');
      await createPublicReservation(
        h.slug,
        input([
          item(h.standard.id, h.standard.planId, {
            checkIn: `2034-03-${day}`,
            checkOut: `2034-03-${next}`,
          }),
        ]),
        addr,
        { now: () => NOW },
      );
    }
    const before = await counts(h.tenantId);
    await expect(
      createPublicReservation(
        h.slug,
        input([
          item(h.standard.id, h.standard.planId, { checkIn: '2034-04-01', checkOut: '2034-04-02' }),
        ]),
        addr,
        { now: () => NOW },
      ),
    ).rejects.toBeInstanceOf(RateLimitedError);
    expect(await counts(h.tenantId)).toEqual(before);
  });

  it('31ª reserva do site que daria certo na hora: RateLimitedError, nada gravado', async () => {
    const h = await hotel('limite-hotel');
    await room(h, h.standard.id, 'S1');
    // 30 reservas do site, cada uma de um IP e numa noite diferente do único quarto.
    const night = (i: number) => {
      const d = new Date(Date.UTC(2034, 2, 1 + i));
      const e = new Date(Date.UTC(2034, 2, 2 + i));
      return { checkIn: d.toISOString().slice(0, 10), checkOut: e.toISOString().slice(0, 10) };
    };
    for (let i = 0; i < 30; i++) {
      await createPublicReservation(
        h.slug,
        input([item(h.standard.id, h.standard.planId, night(i))]),
        ip(),
        { now: () => NOW },
      );
    }
    const before = await counts(h.tenantId);
    const error = await createPublicReservation(
      h.slug,
      input([item(h.standard.id, h.standard.planId, night(40))]),
      ip(),
      { now: () => NOW },
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RateLimitedError);
    expect((error as RateLimitedError).retryAfterSeconds).toBeGreaterThan(0);
    expect((error as RateLimitedError).retryAfterSeconds).toBeLessThanOrEqual(3600);
    expect(await counts(h.tenantId)).toEqual(before);
    // Uma hora depois da primeira, a janela abre de novo.
    const later = new Date(NOW.getTime() + 3_600_001);
    const ok = await createPublicReservation(
      h.slug,
      input([item(h.standard.id, h.standard.planId, night(40))]),
      ip(),
      { now: () => later },
    );
    expect(ok.code).toMatch(/^[A-Z0-9]{6}$/);
  });

  it('30 pedidos recusados (estadia mínima, lotado) não impedem uma reserva válida', async () => {
    const h = await hotel('falhas');
    await room(h, h.standard.id, 'S1');
    await createPriceRule(h.headers, h.slug, {
      roomTypeId: h.standard.id,
      kind: 'DATE_OVERRIDE',
      name: 'Carnaval',
      startDate: '2034-05-01',
      endDate: '2034-05-10',
      amount: 60000,
      minStay: 3,
    });
    // O único quarto já está tomado em CHECK_IN–CHECK_OUT.
    await createPublicReservation(h.slug, input([item(h.standard.id, h.standard.planId)]), ip(), {
      now: () => NOW,
    });
    for (let i = 0; i < 15; i++) {
      await expect(
        createPublicReservation(
          h.slug,
          input([
            item(h.standard.id, h.standard.planId, {
              checkIn: '2034-05-02',
              checkOut: '2034-05-03',
            }),
          ]),
          ip(),
          { now: () => NOW },
        ),
      ).rejects.toBeInstanceOf(MinStayError);
      await expect(
        createPublicReservation(h.slug, input([item(h.standard.id, h.standard.planId)]), ip(), {
          now: () => NOW,
        }),
      ).rejects.toBeInstanceOf(RoomUnavailableError);
    }
    const ok = await createPublicReservation(
      h.slug,
      input([
        item(h.standard.id, h.standard.planId, { checkIn: '2034-06-01', checkOut: '2034-06-02' }),
      ]),
      ip(),
      { now: () => NOW },
    );
    expect(ok.code).toMatch(/^[A-Z0-9]{6}$/);
    expect((await counts(h.tenantId)).reservation).toBe(2);
  });

  it('erro de validação não consome o limite do IP', async () => {
    const h = await hotel('valida-ip');
    await room(h, h.standard.id, 'S1');
    const addr = ip();
    const bad = { ...input([item(h.standard.id, h.standard.planId)]), consent: false };
    for (let i = 0; i < 6; i++) {
      await expect(
        createPublicReservation(h.slug, bad as unknown as PublicReservationInput, addr, {
          now: () => NOW,
        }),
      ).rejects.toBeInstanceOf(ZodError);
    }
    for (let i = 0; i < 5; i++) {
      const day = String(10 + i * 2).padStart(2, '0');
      const next = String(11 + i * 2).padStart(2, '0');
      await createPublicReservation(
        h.slug,
        input([
          item(h.standard.id, h.standard.planId, {
            checkIn: `2034-03-${day}`,
            checkOut: `2034-03-${next}`,
          }),
        ]),
        addr,
        { now: () => NOW },
      );
    }
    expect((await counts(h.tenantId)).reservation).toBe(5);
  });

  it('30 pedidos com plano inventado não gastam o limite do hotel', async () => {
    const h = await hotel('lixo');
    await room(h, h.standard.id, 'S1');
    for (let i = 0; i < 30; i++) {
      await expect(
        createPublicReservation(h.slug, input([item(h.standard.id, randomUUID())]), ip(), {
          now: () => NOW,
        }),
      ).rejects.toBeInstanceOf(PublicPlanError);
    }
    const hits = await owner.query('select count(*)::int n from rate_limit_hit where key = $1', [
      `booking:create:hotel:${h.tenantId}`,
    ]);
    expect(hits.rows[0].n).toBe(0);
    const ok = await createPublicReservation(
      h.slug,
      input([item(h.standard.id, h.standard.planId)]),
      ip(),
      { now: () => NOW },
    );
    expect(ok.code).toMatch(/^[A-Z0-9]{6}$/);
  });

  it('tipo, unidade e datas inválidos também não gastam o limite do hotel', async () => {
    const h = await hotel('lixo2');
    await room(h, h.standard.id, 'S1');
    await room(h, h.suite.id, 'U1');
    const inactiveRoom = await room(h, h.suite.id, 'U-off', 1, false);
    const cases: [string, ReturnType<typeof item>, unknown][] = [
      ['tipo inexistente', item(randomUUID(), h.standard.planId), PublicPlanError],
      [
        'unidade inexistente',
        item(h.suite.id, h.suite.planId, { roomId: randomUUID() }),
        RoomUnavailableError,
      ],
      [
        'unidade inativa',
        item(h.suite.id, h.suite.planId, { roomId: inactiveRoom }),
        RoomUnavailableError,
      ],
      [
        'entrada no passado',
        item(h.standard.id, h.standard.planId, { checkIn: '2033-12-01', checkOut: '2033-12-03' }),
        InvalidStayError,
      ],
    ];
    for (const [label, it_, cls] of cases) {
      await expect(
        createPublicReservation(h.slug, input([it_]), ip(), { now: () => NOW }),
        label,
      ).rejects.toBeInstanceOf(cls as typeof Error);
    }
    const hits = await owner.query('select count(*)::int n from rate_limit_hit where key = $1', [
      `booking:create:hotel:${h.tenantId}`,
    ]);
    expect(hits.rows[0].n).toBe(0);
  });

  it('entrada no passado (fuso do hotel) é recusada, nada gravado', async () => {
    const h = await hotel('passado');
    await room(h, h.standard.id, 'S1');
    await expect(
      createPublicReservation(
        h.slug,
        input([
          item(h.standard.id, h.standard.planId, { checkIn: '2034-01-03', checkOut: '2034-01-05' }),
        ]),
        ip(),
        { now: () => NOW },
      ),
    ).rejects.toBeInstanceOf(InvalidStayError);
    expect((await counts(h.tenantId)).reservation).toBe(0);
  });

  it('ocupação acima do máximo do tipo é recusada, nada gravado', async () => {
    const h = await hotel('lotacao');
    await room(h, h.standard.id, 'S1');
    await expect(
      createPublicReservation(
        h.slug,
        input([item(h.standard.id, h.standard.planId, { adults: 3, children: 1 })]),
        ip(),
        { now: () => NOW },
      ),
    ).rejects.toBeInstanceOf(InvalidStayError);
    expect(await counts(h.tenantId)).toEqual({
      reservation: 0,
      stay: 0,
      guest: 0,
      room_occupancy: 0,
    });
  });
});
