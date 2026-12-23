import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { SubscriptionSuspendedError } from '@/modules/billing/gates';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { ForbiddenError, NotFoundError, UnauthorizedError } from '@/server/auth/errors';
import { listMyTenants, requireMembership, requireSession } from '@/server/auth/session';
import { db } from '@/server/db/client';
import { withTenant } from '@/server/db/tenant';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';

const PASSWORD = 'senha-super-segura';
let owner: pg.Client;

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  await owner.end();
  await db.$disconnect();
});

async function hotel(tag: string) {
  const email = `${tag}@example.com`;
  const result = await registerHotel({
    acceptTerms: true,
    ownerName: 'Maria Souza',
    email,
    password: PASSWORD,
    hotelName: `Hotel ${tag}`,
    slug: `hotel-${tag}`,
  });
  return { ...result, email, headers: await signInHeaders(email, PASSWORD) };
}

/** Cria um usuário e o adiciona como membro com o papel dado (conexão owner, sem RLS). */
async function newUser(tag: string, tenantId: string, role: string) {
  const email = `${tag}@example.com`;
  const res = await getAuth().api.signUpEmail({
    body: { name: tag, email, password: PASSWORD },
  });
  await owner.query(
    `insert into member (id, organization_id, user_id, role, created_at) values (gen_random_uuid(), $1, $2, $3, now())`,
    [tenantId, res.user.id, role],
  );
  return { userId: res.user.id, headers: await signInHeaders(email, PASSWORD) };
}

describe('requireSession', () => {
  it('no session → UnauthorizedError', async () => {
    await expect(requireSession(new Headers())).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('valid session → userId and email', async () => {
    const a = await hotel('sess-a');
    await expect(requireSession(a.headers)).resolves.toEqual({
      userId: a.userId,
      email: a.email,
    });
  });
});

describe('requireMembership', () => {
  it('no session → UnauthorizedError', async () => {
    const a = await hotel('ms-nosess');
    await expect(requireMembership(new Headers(), a.slug)).rejects.toBeInstanceOf(
      UnauthorizedError,
    );
  });

  it('member of A requesting B → ForbiddenError', async () => {
    const a = await hotel('ms-a');
    const b = await hotel('ms-b');
    await expect(requireMembership(a.headers, b.slug)).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('front_desk requesting settings.manage → ForbiddenError', async () => {
    const a = await hotel('ms-fd');
    const fd = await newUser('ms-fd-user', a.tenantId, 'front_desk');
    await expect(requireMembership(fd.headers, a.slug, 'settings.manage')).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    await expect(requireMembership(fd.headers, a.slug, 'frontdesk.operate')).resolves.toEqual({
      userId: fd.userId,
      tenantId: a.tenantId,
      role: 'front_desk',
      tenantStatus: 'TRIAL',
    });
  });

  it('owner requesting settings.manage → returns tenantId and role owner', async () => {
    const a = await hotel('ms-own');
    await expect(requireMembership(a.headers, a.slug, 'settings.manage')).resolves.toEqual({
      userId: a.userId,
      tenantId: a.tenantId,
      role: 'owner',
      tenantStatus: 'TRIAL',
    });
  });

  it('reads the current tenant status and checks permissions before suspension', async () => {
    const a = await hotel('ms-suspended');
    const fd = await newUser('ms-suspended-fd', a.tenantId, 'front_desk');
    await owner.query("update tenant set status = 'SUSPENDED' where id = $1", [a.tenantId]);
    await expect(requireMembership(a.headers, a.slug)).resolves.toMatchObject({
      tenantId: a.tenantId,
      tenantStatus: 'SUSPENDED',
    });
    await expect(requireMembership(a.headers, a.slug, 'settings.manage')).rejects.toBeInstanceOf(
      SubscriptionSuspendedError,
    );
    await expect(requireMembership(fd.headers, a.slug, 'settings.manage')).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    await expect(
      requireMembership(a.headers, a.slug, 'settings.manage', { allowWhenSuspended: true }),
    ).resolves.toMatchObject({ tenantStatus: 'SUSPENDED' });
  });

  it('unknown slug → NotFoundError', async () => {
    const a = await hotel('ms-nf');
    await expect(requireMembership(a.headers, 'nao-existe')).rejects.toBeInstanceOf(NotFoundError);
  });

  it('malformed slug → NotFoundError', async () => {
    const a = await hotel('ms-bad');
    await expect(requireMembership(a.headers, "x'; drop--")).rejects.toBeInstanceOf(NotFoundError);
  });

  it('invalid stored role → ForbiddenError (fail closed)', async () => {
    const a = await hotel('ms-role');
    const odd = await newUser('ms-role-user', a.tenantId, 'superadmin');
    await expect(requireMembership(odd.headers, a.slug)).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe('listMyTenants', () => {
  it('returns both hotels for a user in two orgs', async () => {
    const a = await hotel('lt-a');
    const second = await getAuth().api.createOrganization({
      body: { name: 'Hotel lt-b', slug: 'hotel-lt-b', userId: a.userId },
    });
    await withTenant(second.id, (tx) =>
      tx.tenant.create({
        data: {
          id: second.id,
          slug: 'hotel-lt-b',
          name: 'Hotel lt-b',
          trialEndsAt: new Date('2027-01-01T00:00:00Z'),
        },
      }),
    );
    const list = await listMyTenants(a.userId);
    expect(list).toHaveLength(2);
    expect(list.map((t) => t.slug).sort()).toEqual(['hotel-lt-a', 'hotel-lt-b']);
    expect(list.every((t) => t.role === 'owner')).toBe(true);
    expect(list.find((t) => t.slug === 'hotel-lt-b')?.tenantId).toBe(second.id);
  });

  it('does not list hotels of other users', async () => {
    const a = await hotel('lt-c');
    await hotel('lt-d');
    const list = await listMyTenants(a.userId);
    expect(list.map((t) => t.slug)).toEqual(['hotel-lt-c']);
  });
});
