import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ZodError } from 'zod';

import { EmailTakenError, SlugTakenError, registerHotel } from '@/modules/tenants/register-hotel';
import { db } from '@/server/db/client';
import { withTenant } from '@/server/db/tenant';

import { ownerUrl } from '../setup/db';

const NOW = new Date('2026-12-01T12:00:00Z');
const deps = { now: () => NOW };

let owner: pg.Client;

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  await owner.end();
  await db.$disconnect();
});

function input(tag: string, extra: Record<string, unknown> = {}) {
  return {
    ownerName: 'Maria Souza',
    email: `${tag}@example.com`,
    password: 'senha-super-segura',
    hotelName: `Pousada ${tag}`,
    ...extra,
  };
}

describe('registerHotel', () => {
  it('creates user, org, tenant in TRIAL with trialEndsAt = now+30d', async () => {
    const result = await registerHotel(input('um', { slug: 'pousada-um' }), deps);
    expect(result.slug).toBe('pousada-um');

    const user = await db.user.findUnique({ where: { id: result.userId } });
    expect(user?.email).toBe('um@example.com');
    const org = await db.organization.findUnique({ where: { id: result.tenantId } });
    expect(org?.slug).toBe('pousada-um');

    const tenant = await withTenant(result.tenantId, (tx) =>
      tx.tenant.findUniqueOrThrow({ where: { id: result.tenantId } }),
    );
    expect(tenant.status).toBe('TRIAL');
    expect(tenant.trialEndsAt.toISOString()).toBe('2026-12-31T12:00:00.000Z');
    expect(tenant.timezone).toBe('America/Sao_Paulo');
    expect(tenant.checkInTime).toBe('14:00');
    expect(tenant.checkOutTime).toBe('11:00');
  });

  it('derives the slug from the hotel name when omitted', async () => {
    const result = await registerHotel(input('dois', { hotelName: 'Pousada Água Viva' }), deps);
    expect(result.slug).toBe('pousada-agua-viva');
  });

  it('creator is owner member', async () => {
    const result = await registerHotel(input('tres', { slug: 'pousada-tres' }), deps);
    const member = await db.member.findFirstOrThrow({
      where: { organizationId: result.tenantId, userId: result.userId },
    });
    expect(member.role).toBe('owner');
  });

  it('duplicate slug → SlugTakenError and no orphan user', async () => {
    await registerHotel(input('quatro', { slug: 'pousada-dup' }), deps);
    const second = input('cinco', { slug: 'pousada-dup' });
    await expect(registerHotel(second, deps)).rejects.toBeInstanceOf(SlugTakenError);
    expect(await db.user.count({ where: { email: second.email } })).toBe(0);
  });

  it('duplicate email → EmailTakenError', async () => {
    await registerHotel(input('seis', { slug: 'pousada-seis' }), deps);
    await expect(
      registerHotel(input('seis', { slug: 'pousada-seis-b' }), deps),
    ).rejects.toBeInstanceOf(EmailTakenError);
  });

  it('reserved slug rejected', async () => {
    const data = input('sete', { slug: 'api' });
    await expect(registerHotel(data, deps)).rejects.toBeInstanceOf(SlugTakenError);
    expect(await db.user.count({ where: { email: data.email } })).toBe(0);
  });

  it('invalid input → ZodError', async () => {
    await expect(registerHotel(input('oito', { password: 'curta' }), deps)).rejects.toBeInstanceOf(
      ZodError,
    );
  });

  it('slug held only by a tenant (invisible under RLS) is still taken', async () => {
    // A organization tem outro slug; só tenant_id_by_slug (SECURITY DEFINER) enxerga o tenant.
    const data = input('nove', { slug: 'slug-corrida' });
    const { id } = (
      await owner.query<{ id: string }>(
        `insert into organization (id, name, slug, created_at)
         values (gen_random_uuid(), 'x', 'outro-slug', now()) returning id`,
      )
    ).rows[0]!;
    await owner.query(
      `insert into tenant (id, slug, name, trial_ends_at) values ($1, 'slug-corrida', 'x', now())`,
      [id],
    );
    await expect(registerHotel(data, deps)).rejects.toBeInstanceOf(SlugTakenError);
    expect(await db.user.count({ where: { email: data.email } })).toBe(0);
  });
});
