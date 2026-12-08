import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { hotelLider } from '@/brands/hotel-lider/brand';
import { seedPilot } from '@/modules/demo/seed-pilot';
import { getPublicBrand } from '@/modules/tenants/public-brand';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { db } from '@/server/db/client';

import { ownerUrl } from '../setup/db';
import { deleteTenantBySlugAsOwner } from '../setup/factories';

let owner: pg.Client;
const suffix = randomUUID().slice(0, 6);
const slug = `piloto-${suffix}`;
const email = `piloto-${suffix}@phzm.local`;
const hotelName = `Hotel Piloto ${suffix}`;
const password = 'senha-piloto-segura';

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  await deleteTenantBySlugAsOwner(owner, slug);
  const ofUser = '(select id from "user" where email = $1)';
  await owner.query(`delete from session where user_id in ${ofUser}`, [email]);
  await owner.query(`delete from account where user_id in ${ofUser}`, [email]);
  await owner.query('delete from "user" where email = $1', [email]);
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
  it('cria o hotel com o nome dado e a marca; rodar de novo não muda nada', async () => {
    const options = {
      slug,
      email,
      password,
      hotelName,
      ownerName: 'Dono do Piloto',
      brandKey: hotelLider.key,
    };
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
  });
});

describe('seedPilot com slug de outro dono', () => {
  const otherSlug = `alheio-${suffix}`;
  const otherEmail = `alheio-${suffix}@example.com`;
  const pilotEmail = `intruso-${suffix}@phzm.local`;

  beforeAll(async () => {
    await registerHotel({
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
