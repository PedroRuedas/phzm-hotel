import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ZodError } from 'zod';

import { TERMS_VERSION } from '@/modules/billing/terms';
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
    acceptTerms: true as const,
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

  it('sem aceitar os termos → ZodError no campo acceptTerms', async () => {
    const data = input('sem-termos', { acceptTerms: false });
    const error = await registerHotel(data as never, deps).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ZodError);
    expect((error as ZodError).issues[0]?.path).toEqual(['acceptTerms']);
    expect(await db.user.count({ where: { email: data.email } })).toBe(0);
  });

  it('com aceite cria a assinatura POUSADA mensal com a versão dos termos e audita', async () => {
    const result = await registerHotel(input('termos', { slug: 'pousada-termos' }), deps);
    const { sub, audit } = await withTenant(result.tenantId, async (tx) => ({
      sub: await tx.subscription.findUniqueOrThrow({ where: { tenantId: result.tenantId } }),
      audit: await tx.auditLog.findFirstOrThrow({
        where: { tenantId: result.tenantId, action: 'tenant.terms_accepted' },
      }),
    }));
    expect(sub.plan).toBe('POUSADA');
    expect(sub.billingCycle).toBe('MONTHLY');
    expect(sub.termsVersion).toBe(TERMS_VERSION);
    expect(sub.termsAcceptedAt?.toISOString()).toBe(NOW.toISOString());
    expect(audit.metadata).toEqual({ termsVersion: TERMS_VERSION });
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

  it('reserved slug is caught regardless of case and surrounding spaces', async () => {
    await expect(registerHotel(input('caixa1', { slug: 'API' }), deps)).rejects.toBeInstanceOf(
      SlugTakenError,
    );
    await expect(registerHotel(input('caixa2', { slug: ' Admin ' }), deps)).rejects.toBeInstanceOf(
      SlugTakenError,
    );
    expect(
      await db.user.count({
        where: { email: { in: ['caixa1@example.com', 'caixa2@example.com'] } },
      }),
    ).toBe(0);
  });

  it.each([
    ['spaces', 'meu hotel'],
    ['slash', 'meu/hotel'],
    ['empty string', ''],
    ['49 characters', 'a'.repeat(49)],
    ['leading hyphen', '-hotel'],
    ['double hyphen', 'meu--hotel'],
  ])('invalid slug (%s) → ZodError', async (_label, slug) => {
    await expect(registerHotel(input('slugruim', { slug }), deps)).rejects.toBeInstanceOf(ZodError);
    expect(await db.user.count({ where: { email: 'slugruim@example.com' } })).toBe(0);
  });

  it('accepts a 48-character slug and normalizes case', async () => {
    const result = await registerHotel(input('limite', { slug: 'B'.repeat(48) }), deps);
    expect(result.slug).toBe('b'.repeat(48));
  });
});

async function withFailingTrigger(
  table: 'tenant' | 'organization',
  slug: string,
  run: () => Promise<void>,
): Promise<void> {
  const fn = `boom_${table}`;
  await owner.query(
    `create function ${fn}() returns trigger language plpgsql as
     $$ begin raise exception 'boom'; end $$`,
  );
  await owner.query(
    `create trigger ${fn}_trg before insert on ${table} for each row
     when (new.slug = '${slug}') execute function ${fn}()`,
  );
  try {
    await run();
  } finally {
    await owner.query(`drop trigger if exists ${fn}_trg on ${table}`);
    await owner.query(`drop function if exists ${fn}()`);
  }
}

async function countRows(email: string, slug: string) {
  const count = async (sql: string, param: string) =>
    Number((await owner.query<{ n: string }>(sql, [param])).rows[0]!.n);
  return {
    users: await count('select count(*) n from "user" where email = $1', email),
    orgs: await count('select count(*) n from organization where slug = $1', slug),
    members: await count(
      'select count(*) n from member m join organization o on o.id = m.organization_id where o.slug = $1',
      slug,
    ),
    tenants: await count('select count(*) n from tenant where slug = $1', slug),
    accounts: await count(
      `select count(*) n from account a join "user" u on u.id = a.user_id where u.email = $1`,
      email,
    ),
  };
}

describe('registerHotel compensation', () => {
  const zero = { users: 0, orgs: 0, members: 0, tenants: 0, accounts: 0 };

  it('tenant insert fails → user, organization, member and account are removed', async () => {
    const data = input('comp-tenant', { slug: 'comp-tenant' });
    await withFailingTrigger('tenant', 'comp-tenant', async () => {
      await expect(registerHotel(data, deps)).rejects.toThrow(/boom/);
    });
    expect(await countRows(data.email, 'comp-tenant')).toEqual(zero);
  });

  it('organization insert fails → user is removed (no org exists yet)', async () => {
    const data = input('comp-org', { slug: 'comp-org' });
    await withFailingTrigger('organization', 'comp-org', async () => {
      await expect(registerHotel(data, deps)).rejects.toThrow();
    });
    expect(await countRows(data.email, 'comp-org')).toEqual(zero);
  });

  it('can register again after a compensated failure', async () => {
    const result = await registerHotel(input('comp-tenant', { slug: 'comp-tenant' }), deps);
    expect(result.slug).toBe('comp-tenant');
  });
});
