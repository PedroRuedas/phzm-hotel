import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { hotelLider } from '@/brands/hotel-lider/brand';
import { hotelLiderFloorPlan } from '@/brands/hotel-lider/floor-plan';
import { addDays, todayIn } from '@/lib/dates';
import { createPublicReservation } from '@/modules/booking/public-booking';
import { seedDemo } from '@/modules/demo/seed-demo';
import {
  PILOT_PAST_GUESTS,
  pruneLegacyLiderInventory,
  seedLiderInventory,
} from '@/modules/demo/seed-lider-inventory';
import { PILOT, PILOT_SAMPLE_GUEST_EMAIL, seedPilot } from '@/modules/demo/seed-pilot';
import { FakeMp } from '@/modules/payments/mp/fake-client';
import { bookDeskReservation } from '@/modules/reservations/desk';
import { getPublicBrand } from '@/modules/tenants/public-brand';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { db } from '@/server/db/client';
import { withTenant } from '@/server/db/tenant';
import { openSecret } from '@/server/security/secrets';

import { ownerUrl } from '../setup/db';
import { deleteTenantBySlugAsOwner } from '../setup/factories';

let owner: pg.Client;
const suffix = randomUUID().slice(0, 6);
const slug = `piloto-${suffix}`;
const email = `piloto-${suffix}@phzm.local`;
const mpSlug = `piloto-mp-${suffix}`;
const mpEmail = `piloto-mp-${suffix}@phzm.local`;
const hotelName = `Hotel Piloto ${suffix}`;
const password = 'senha-piloto-segura';

afterEach(() => vi.unstubAllEnvs());

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  const ofUser = '(select id from "user" where email = $1)';
  for (const pilot of [
    { slug, email },
    { slug: mpSlug, email: mpEmail },
  ]) {
    await deleteTenantBySlugAsOwner(owner, pilot.slug);
    await owner.query(`delete from session where user_id in ${ofUser}`, [pilot.email]);
    await owner.query(`delete from account where user_id in ${ofUser}`, [pilot.email]);
    await owner.query('delete from "user" where email = $1', [pilot.email]);
  }
  await owner.end();
  await db.$disconnect();
});

const brandAudits = async (): Promise<number> =>
  (
    await owner.query<{ n: number }>(
      `select count(*)::int as n from audit_log
       where action = 'tenant.brand_changed'
         and tenant_id = (select id from organization where slug = $1)`,
      [slug],
    )
  ).rows[0]!.n;

describe('seedPilot', () => {
  const options = {
    slug,
    email,
    password,
    hotelName,
    ownerName: 'Dono do Piloto',
    brandKey: hotelLider.key,
  };
  const connection = async (pilotSlug: string) =>
    (
      await owner.query<{
        mp_user_id: string;
        status: string;
        live_mode: boolean;
        access_token_enc: string;
        connected_at: Date;
      }>(
        `select mp_user_id, status, live_mode, access_token_enc, connected_at from mp_connection
         where tenant_id = (select id from organization where slug = $1)`,
        [pilotSlug],
      )
    ).rows;

  it('cria o hotel com o nome dado e a marca; rodar de novo não muda nada', async () => {
    vi.stubEnv('MP_TEST_ACCESS_TOKEN', undefined);
    vi.stubEnv('PAYMENTS_ENCRYPTION_KEY', undefined);
    const first = await seedPilot(owner, options);
    expect(first).toMatchObject({ created: true, slug, email, brandChanged: true });

    const names = await owner.query<{ org: string; tenant: string }>(
      `select o.name as org, t.name as tenant
       from organization o join tenant t on t.id = o.id where o.slug = $1`,
      [slug],
    );
    expect(names.rows[0]).toEqual({ org: hotelName, tenant: hotelName });
    const rooms = await owner.query<{ n: number }>(
      'select count(*)::int as n from room where tenant_id = (select id from organization where slug = $1)',
      [slug],
    );
    expect(rooms.rows[0]!.n).toBe(6);

    const brand = await getPublicBrand(slug);
    expect(brand?.tenantName).toBe(hotelName);
    expect(brand?.brand.key).toBe(hotelLider.key);
    expect(await brandAudits()).toBe(1);

    const settings = await owner.query(
      `select public_booking_enabled, pix_key, pix_holder_name from tenant_settings
       where tenant_id = (select id from organization where slug = $1)`,
      [slug],
    );
    expect(settings.rows[0]).toEqual({
      public_booking_enabled: true,
      pix_key: 'pix-teste@phzm.local',
      pix_holder_name: 'Hotel Líder (teste)',
    });
    const sample = () =>
      owner.query<{ status: string; public_token: string | null; hold: Date | null }>(
        `select r.status, r.public_token, r.hold_expires_at as hold
         from reservation r join guest g on g.id = r.guest_id and g.tenant_id = r.tenant_id
         where r.tenant_id = (select id from organization where slug = $1)
           and g.email = 'hospede-exemplo@phzm.local'`,
        [slug],
      );
    const sampleRows = (await sample()).rows;
    expect(sampleRows).toHaveLength(1);
    expect(sampleRows[0]!.status).toBe('PENDING');
    expect(sampleRows[0]!.public_token).toBeTruthy();
    expect(sampleRows[0]!.hold).toBeInstanceOf(Date);
    // Prazo longo: o worker não expira a reserva de exemplo assim que roda.
    const sixDays = Date.now() + 6 * 24 * 3600 * 1000;
    expect(sampleRows[0]!.hold!.getTime()).toBeGreaterThan(sixDays);
    const reservationCount = async () =>
      (
        await owner.query<{ n: number }>(
          'select count(*)::int as n from reservation where tenant_id = (select id from organization where slug = $1)',
          [slug],
        )
      ).rows[0]!.n;
    const before = await reservationCount();

    const second = await seedPilot(owner, options);
    expect(second).toMatchObject({ created: false, brandChanged: false });
    expect(await brandAudits()).toBe(1);
    expect((await sample()).rows).toEqual(sampleRows);
    expect(await reservationCount()).toBe(before);
    expect(await connection(slug)).toEqual([]);
  });

  it('deixa o piloto numa assinatura HOTEL ativa por 1 ano; rodar de novo não mexe (D10)', async () => {
    vi.stubEnv('MP_TEST_ACCESS_TOKEN', undefined);
    const subscription = async () =>
      (
        await owner.query<{ status: string; plan: string; end: Date | null }>(
          `select t.status::text as status, s.plan::text as plan, s.current_period_end as end
             from tenant t join subscription s on s.tenant_id = t.id
            where t.slug = $1`,
          [slug],
        )
      ).rows[0]!;
    const yearAhead = Date.now() + 360 * 24 * 3600 * 1000;
    // O primeiro teste já rodou o seed neste slug.
    const first = await subscription();
    expect(first.status).toBe('ACTIVE');
    expect(first.plan).toBe('HOTEL');
    expect(first.end!.getTime()).toBeGreaterThan(yearAhead);

    await seedPilot(owner, options);
    expect(await subscription()).toEqual(first);

    // Piloto antigo, com o período vencido e suspenso: o seed reativa antes de usar o painel.
    await owner.query(
      `update subscription set current_period_end = now() - interval '90 days'
        where tenant_id = (select id from tenant where slug = $1)`,
      [slug],
    );
    await owner.query(`update tenant set status = 'SUSPENDED' where slug = $1`, [slug]);
    await seedPilot(owner, options);
    const renewed = await subscription();
    expect(renewed.status).toBe('ACTIVE');
    expect(renewed.end!.getTime()).toBeGreaterThan(yearAhead);
  });

  it('conecta a conta de teste ao piloto existente uma vez, fora de produção', async () => {
    const mp = new FakeMp();
    const token = 'TEST-piloto';
    const pilot = { ...options, slug: mpSlug, email: mpEmail };
    vi.stubEnv('MP_TEST_ACCESS_TOKEN', token);
    vi.stubEnv('PAYMENTS_ENCRYPTION_KEY', undefined);

    vi.stubEnv('NODE_ENV', 'production');
    await seedPilot(owner, pilot, { mp });
    expect(await connection(mpSlug)).toEqual([]);
    expect(mp.calls).toEqual([]);

    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('PAYMENTS_ENCRYPTION_KEY', Buffer.alloc(32, 1).toString('base64'));
    await seedPilot(owner, pilot, { mp });
    const connected = await connection(mpSlug);
    expect(connected).toEqual([
      expect.objectContaining({
        mp_user_id: mp.sellerUserId,
        status: 'CONNECTED',
        live_mode: false,
      }),
    ]);
    expect(connected[0]!.access_token_enc).not.toBe(token);
    expect(openSecret(connected[0]!.access_token_enc)).toBe(token);

    await seedPilot(owner, pilot, { mp });
    expect(await connection(mpSlug)).toEqual(connected);
    expect(mp.callsTo('me')).toEqual([{ method: 'me', accessToken: token, args: [] }]);
    const audits = await owner.query(
      `select id from audit_log where action = 'payments.connected'
       and tenant_id = (select id from organization where slug = $1)`,
      [mpSlug],
    );
    expect(audits.rows).toHaveLength(1);
  });
});

describe('seedPilot com slug de outro dono', () => {
  const otherSlug = `alheio-${suffix}`;
  const otherEmail = `alheio-${suffix}@example.com`;
  const pilotEmail = `intruso-${suffix}@phzm.local`;

  beforeAll(async () => {
    await registerHotel({
      acceptTerms: true,
      ownerName: 'Outra Dona',
      email: otherEmail,
      password,
      hotelName: `Pousada Alheia ${suffix}`,
      slug: otherSlug,
    });
  });

  afterAll(async () => {
    await deleteTenantBySlugAsOwner(owner, otherSlug);
    for (const e of [otherEmail, pilotEmail]) {
      const ofUser = '(select id from "user" where email = $1)';
      await owner.query(`delete from session where user_id in ${ofUser}`, [e]);
      await owner.query(`delete from account where user_id in ${ofUser}`, [e]);
      await owner.query('delete from "user" where email = $1', [e]);
    }
  });

  it('recusa em pt-BR e não aplica a marca nem cria o usuário do piloto', async () => {
    await expect(
      seedPilot(owner, {
        slug: otherSlug,
        email: pilotEmail,
        password,
        hotelName: 'Hotel Líder',
        brandKey: hotelLider.key,
      }),
    ).rejects.toThrow(/já existe e pertence a outro dono/);

    expect(await getPublicBrand(otherSlug)).toBeNull();
    const audits = await owner.query<{ n: number }>(
      `select count(*)::int as n from audit_log
       where action = 'tenant.brand_changed'
         and tenant_id = (select id from organization where slug = $1)`,
      [otherSlug],
    );
    expect(audits.rows[0]!.n).toBe(0);
    const users = await owner.query('select 1 from "user" where email = $1', [pilotEmail]);
    expect(users.rowCount).toBe(0);
  });
});

describe('seedPilot no slug canônico com o inventário antigo da demo', () => {
  const liderNames = hotelLiderFloorPlan.categories.map((c) => c.name).sort();
  const ofTenant = '(select id from organization where slug = $1)';

  afterAll(async () => {
    await deleteTenantBySlugAsOwner(owner, PILOT.slug);
    const ofUser = '(select id from "user" where email = $1)';
    await owner.query(`delete from session where user_id in ${ofUser}`, [PILOT.email]);
    await owner.query(`delete from account where user_id in ${ofUser}`, [PILOT.email]);
    await owner.query('delete from "user" where email = $1', [PILOT.email]);
  });

  const roomTypes = async () =>
    (
      await owner.query<{ name: string; picks: boolean }>(
        `select name, guest_picks_unit as picks from room_type
         where tenant_id = ${ofTenant} order by name`,
        [PILOT.slug],
      )
    ).rows;
  const counts = async () =>
    (
      await owner.query(
        `select
           (select count(*)::int from room_type where tenant_id = t.id) as types,
           (select count(*)::int from room where tenant_id = t.id) as rooms,
           (select count(*)::int from rate_plan where tenant_id = t.id) as plans,
           (select count(*)::int from reservation where tenant_id = t.id) as reservations,
           (select count(*)::int from block where tenant_id = t.id) as blocks,
           (select count(*)::int from room_occupancy where tenant_id = t.id) as occupancies,
           (select count(*)::int from folio_item where tenant_id = t.id) as charges,
           (select count(*)::int from payment where tenant_id = t.id) as payments,
           (select count(*)::int from housekeeping_event where tenant_id = t.id) as housekeeping,
           (select count(*)::int from audit_log where tenant_id = t.id) as audits
         from tenant t where t.id = ${ofTenant}`,
        [PILOT.slug],
      )
    ).rows[0];
  const sampleStays = async () =>
    (
      await owner.query<{ status: string; type: string }>(
        `select r.status, rt.name as type
         from reservation r
         join guest g on g.id = r.guest_id and g.tenant_id = r.tenant_id
         join stay s on s.reservation_id = r.id and s.tenant_id = r.tenant_id
         join room rm on rm.id = s.room_id and rm.tenant_id = s.tenant_id
         join room_type rt on rt.id = rm.room_type_id and rt.tenant_id = rm.tenant_id
         where r.tenant_id = ${ofTenant} and g.email = $2`,
        [PILOT.slug, PILOT_SAMPLE_GUEST_EMAIL],
      )
    ).rows;

  it('remove os tipos antigos e a demo deles, recria a reserva de exemplo no Líder e é idempotente', async () => {
    const now = new Date();
    // Como um banco semeado pela versão antiga: a demo no slug canônico e a reserva de
    // exemplo do site no tipo mais antigo ("Standard").
    await seedDemo({ ...PILOT, password });
    const { rows: tenantRows } = await owner.query<{ id: string; userId: string }>(
      `select o.id, m.user_id as "userId" from organization o
       join member m on m.organization_id = o.id and m.role = 'owner' where o.slug = $1`,
      [PILOT.slug],
    );
    const tenant = tenantRows[0]!;
    const planOf = async (type: string) =>
      (
        await owner.query<{ id: string; roomTypeId: string }>(
          `select p.id, p.room_type_id as "roomTypeId" from rate_plan p
           join room_type t on t.id = p.room_type_id where p.tenant_id = $1 and t.name = $2`,
          [tenant.id, type],
        )
      ).rows[0]!;
    const standard = await planOf('Standard');
    const checkIn = addDays(todayIn('America/Sao_Paulo', now), 40);
    await createPublicReservation(
      PILOT.slug,
      {
        guest: {
          name: 'Hóspede Exemplo',
          phone: '+5511900000000',
          email: PILOT_SAMPLE_GUEST_EMAIL,
        },
        items: [
          {
            roomTypeId: standard.roomTypeId,
            ratePlanId: standard.id,
            checkIn,
            checkOut: addDays(checkIn, 2),
            adults: 2,
          },
        ],
        consent: true,
      },
      `seed-test:${suffix}`,
    );
    expect(await sampleStays()).toEqual([{ status: 'PENDING', type: 'Standard' }]);

    // Uma reserva com estadias no tipo antigo E no Líder: a limpeza recusa sem apagar nada.
    await seedLiderInventory(tenant.id, tenant.userId, now);
    const roomOf = async (name: string) =>
      (
        await owner.query<{ id: string }>(
          'select id from room where tenant_id = $1 and name = $2',
          [tenant.id, name],
        )
      ).rows[0]!.id;
    const luxo = await planOf(hotelLiderFloorPlan.categories[1]!.name);
    const mixedIn = addDays(checkIn, 10);
    const stay = (roomId: string, ratePlanId: string) => ({
      roomId,
      ratePlanId,
      checkIn: mixedIn,
      checkOut: addDays(mixedIn, 2),
      adults: 2,
    });
    const mixed = await withTenant(tenant.id, async (tx) =>
      bookDeskReservation(tx, {
        tenantId: tenant.id,
        userId: tenant.userId,
        code: 'MIX001',
        now,
        input: {
          guest: { name: 'Hóspede Misto' },
          stays: [stay(await roomOf('101'), standard.id), stay(await roomOf('68'), luxo.id)],
        },
      }),
    );
    const beforeRefusal = await counts();
    // Banco fora desta máquina: a limpeza recusa antes de apagar qualquer coisa.
    await expect(
      pruneLegacyLiderInventory(tenant.id, tenant.userId, 'postgres://u:p@db.example.com/phzm'),
    ).rejects.toThrow(/fora desta máquina/);
    expect(await counts()).toEqual(beforeRefusal);
    await expect(seedPilot(owner, { ...PILOT, password })).rejects.toThrow(/MIX001/);
    expect(await counts()).toEqual(beforeRefusal);
    for (const sql of [
      'delete from room_occupancy where tenant_id = $1 and stay_id in (select id from stay where tenant_id = $1 and reservation_id = $2)',
      'delete from stay where tenant_id = $1 and reservation_id = $2',
      'delete from reservation_guest where tenant_id = $1 and reservation_id = $2',
      'delete from reservation where tenant_id = $1 and id = $2',
    ]) {
      await owner.query(sql, [tenant.id, mixed.reservationId]);
    }

    const logs: string[] = [];
    const log = (message: string) => logs.push(message);
    await seedPilot(owner, { ...PILOT, password, log });
    expect(await roomTypes()).toEqual(liderNames.map((name) => ({ name, picks: true })));
    const legacyLeft = await owner.query(
      `select 1 from room where tenant_id = $1 and name in ('101','102','103','201','202','203')`,
      [tenant.id],
    );
    expect(legacyLeft.rowCount).toBe(0);
    // A demo antiga (5 reservas do balcão) e a reserva de exemplo no "Standard" sumiram; a
    // de exemplo foi recriada num tipo do Líder.
    const stays = await sampleStays();
    expect(stays).toHaveLength(1);
    expect(stays[0]!.status).toBe('PENDING');
    expect(liderNames).toContain(stays[0]!.type);
    const names = await owner.query<{ name: string }>(
      `select g.name from reservation r join guest g on g.id = r.guest_id and g.tenant_id = r.tenant_id
       where r.tenant_id = $1`,
      [tenant.id],
    );
    expect(names.rows.map((r) => r.name).sort()).toEqual(
      [
        'Hóspede de exemplo HLP001',
        'Hóspede de exemplo HLP002',
        'Hóspede Exemplo',
        ...PILOT_PAST_GUESTS,
      ].sort(),
    );

    // Operação de exemplo (Fase 5A): hospedagens encerradas nos últimos 30 dias, com
    // consumos, pagamento aprovado na saída e os quartos de quem saiu hoje sujos.
    const today = todayIn('America/Sao_Paulo', now);
    const past = await owner.query<{ code: string; check_out: string; balance: number }>(
      `select r.code, s.check_out::text as check_out,
              (r.total + coalesce((select sum(f.amount) from folio_item f
                                    where f.reservation_id = r.id and f.voided_at is null), 0)
                       - coalesce((select sum(p.amount) from payment p
                                    where p.reservation_id = r.id and p.status = 'APPROVED'), 0)
              )::int as balance
         from reservation r join stay s on s.reservation_id = r.id
        where r.tenant_id = $1 and r.status = 'CHECKED_OUT' order by r.code`,
      [tenant.id],
    );
    expect(past.rows).toHaveLength(PILOT_PAST_GUESTS.length);
    for (const row of past.rows) {
      expect(row.balance).toBe(0);
      expect(row.check_out <= today).toBe(true);
    }
    const approved = await owner.query<{ approved_at: Date }>(
      `select approved_at from payment where tenant_id = $1 and status = 'APPROVED'`,
      [tenant.id],
    );
    expect(approved.rows.length).toBeGreaterThanOrEqual(PILOT_PAST_GUESTS.length);
    for (const { approved_at } of approved.rows) {
      expect(approved_at.getTime()).toBeLessThanOrEqual(Date.now());
      expect(approved_at.getTime()).toBeGreaterThan(now.getTime() - 30 * 24 * 3600 * 1000);
    }
    const charges = await owner.query<{ n: number }>(
      `select count(*)::int as n from folio_item where tenant_id = $1 and voided_at is null`,
      [tenant.id],
    );
    expect(charges.rows[0]!.n).toBeGreaterThan(0);
    const leftToday = past.rows.filter((r) => r.check_out === today).length;
    const dirty = await owner.query<{ n: number; events: number }>(
      `select count(*)::int as n,
              (select count(*)::int from housekeeping_event
                where tenant_id = $1 and "to" = 'DIRTY' and source = 'CHECKOUT') as events
         from room where tenant_id = $1 and housekeeping_status = 'DIRTY'`,
      [tenant.id],
    );
    expect(dirty.rows[0]).toEqual({ n: leftToday, events: leftToday });
    expect(leftToday).toBeGreaterThan(0);
    const reconciled = await owner.query<{ metadata: { removedRoomTypes: string[] } }>(
      `select metadata from audit_log where tenant_id = $1 and action = 'pilot.legacy_inventory_removed'`,
      [tenant.id],
    );
    expect(reconciled.rows).toHaveLength(1);
    expect(reconciled.rows[0]!.metadata.removedRoomTypes.sort()).toEqual(
      ['Standard', 'Suíte Vista Mar'].sort(),
    );
    expect(logs.some((m) => /Standard/.test(m) && /Suíte Vista Mar/.test(m))).toBe(true);

    const settled = await counts();
    const again: string[] = [];
    await seedPilot(owner, { ...PILOT, password, log: (m) => again.push(m) });
    expect(await counts()).toEqual(settled);
    expect(again.some((m) => /Standard/.test(m))).toBe(false);

    // D10: o Líder fica ativo no plano HOTEL (o primeiro tick não o suspende).
    const sub = await owner.query<{ status: string; plan: string; end: Date }>(
      `select t.status::text as status, s.plan::text as plan, s.current_period_end as end
         from tenant t join subscription s on s.tenant_id = t.id where t.id = $1`,
      [tenant.id],
    );
    expect(sub.rows[0]).toMatchObject({ status: 'ACTIVE', plan: 'HOTEL' });
    expect(sub.rows[0]!.end.getTime()).toBeGreaterThan(Date.now() + 360 * 24 * 3600 * 1000);
  });
});
