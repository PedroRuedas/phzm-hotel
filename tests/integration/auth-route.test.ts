import { randomUUID } from 'node:crypto';

import { afterAll, describe, expect, it } from 'vitest';

import { inviteMember } from '@/modules/invitations/invitations';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { db } from '@/server/db/client';
import { withTenant } from '@/server/db/tenant';

afterAll(async () => {
  await db.$disconnect();
});

function post(path: string, body: unknown, cookie?: string): Request {
  return new Request(`http://localhost:3000/api/auth${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'http://localhost:3000',
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  });
}

describe('auth HTTP surface', () => {
  it('signed-in user cannot create an organization (no tenant) over HTTP', async () => {
    const auth = getAuth();
    await registerHotel(
      {
        acceptTerms: true,
        ownerName: 'Ana Dona',
        email: 'ana@example.com',
        password: 'senha-super-segura',
        hotelName: 'Hotel Ana',
        slug: 'hotel-ana',
      },
      { now: () => new Date('2026-12-01T12:00:00Z') },
    );
    const signIn = await auth.handler(
      post('/sign-in/email', { email: 'ana@example.com', password: 'senha-super-segura' }),
    );
    expect(signIn.status).toBe(200);
    const cookie = signIn.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ');
    expect(cookie).toContain('session_token');

    const before = await db.organization.count();
    const res = await auth.handler(
      post('/organization/create', { name: 'Sem Tenant', slug: 'sem-tenant' }, cookie),
    );
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await db.organization.count()).toBe(before);
    expect(await db.organization.findUnique({ where: { slug: 'sem-tenant' } })).toBeNull();
  });

  it('member/invitation mutations are refused over HTTP (only audited wrappers may run them)', async () => {
    const auth = getAuth();
    const password = 'senha-super-segura';
    const hotel = await registerHotel({
      acceptTerms: true,
      ownerName: 'Bia Dona',
      email: 'bia@example.com',
      password,
      hotelName: 'Hotel Bia',
      slug: 'hotel-bia',
    });
    const login = async (email: string) => {
      const res = await auth.handler(post('/sign-in/email', { email, password }));
      expect(res.status).toBe(200);
      return res.headers
        .getSetCookie()
        .map((c) => c.split(';')[0])
        .join('; ');
    };
    const ownerCookie = await login('bia@example.com');

    const staff = await auth.api.signUpEmail({
      body: { name: 'Staff', email: 'bia-staff@example.com', password },
    });
    const staffMember = await db.member.create({
      data: {
        id: randomUUID(),
        organizationId: hotel.tenantId,
        userId: staff.user.id,
        role: 'front_desk',
      },
    });

    const invitee = await auth.api.signUpEmail({
      body: { name: 'Novo', email: 'bia-novo@example.com', password },
    });
    const ownerHeaders = new Headers({ cookie: ownerCookie });
    const { invitationId } = await inviteMember(ownerHeaders, hotel.slug, {
      email: 'bia-novo@example.com',
      role: 'housekeeping',
    });
    const inviteeCookie = await login('bia-novo@example.com');

    await withTenant(hotel.tenantId, (tx) =>
      tx.tenant.update({ where: { id: hotel.tenantId }, data: { status: 'SUSPENDED' } }),
    );
    const { POST } = await import('@/app/api/auth/[...all]/route');
    const invitationsBefore = await db.invitation.count();
    const membersBefore = await db.member.count();

    const attempts: Array<[string, unknown, string]> = [
      [
        '/organization/invite-member',
        { email: 'x@example.com', role: 'owner', organizationId: hotel.tenantId },
        ownerCookie,
      ],
      ['/organization/accept-invitation', { invitationId }, inviteeCookie],
      ['/organization/cancel-invitation', { invitationId }, ownerCookie],
      ['/organization/reject-invitation', { invitationId }, inviteeCookie],
      ['/organization/create', { name: 'Sem Tenant', slug: 'sem-tenant' }, ownerCookie],
      [
        '/organization/update',
        { organizationId: hotel.tenantId, data: { name: 'Alterado' } },
        ownerCookie,
      ],
      ['/organization/delete', { organizationId: hotel.tenantId }, ownerCookie],
      ['/organization/leave', { organizationId: hotel.tenantId }, ownerCookie],
      [
        '/organization/update-member-role',
        { memberId: staffMember.id, role: 'owner', organizationId: hotel.tenantId },
        ownerCookie,
      ],
      [
        '/organization/remove-member',
        { memberIdOrEmail: staffMember.id, organizationId: hotel.tenantId },
        ownerCookie,
      ],
    ];
    for (const [path, body, cookie] of attempts) {
      const res = await POST(post(path, body, cookie));
      expect(res.status, path).toBe(404);
      const direct = await auth.handler(post(path, body, cookie));
      expect(direct.status, path).toBe(404);
    }

    expect(await db.organization.findUnique({ where: { id: hotel.tenantId } })).toMatchObject({
      name: 'Hotel Bia',
    });
    expect(await db.invitation.count()).toBe(invitationsBefore);
    expect(await db.member.count()).toBe(membersBefore);
    expect((await db.invitation.findUnique({ where: { id: invitationId } }))?.status).toBe(
      'pending',
    );
    expect(await db.member.findFirst({ where: { userId: invitee.user.id } })).toBeNull();
    expect((await db.member.findUnique({ where: { id: staffMember.id } }))?.role).toBe(
      'front_desk',
    );
  });

  it('route handler only serves the allowlist: every other Better Auth endpoint is 404 (C1/I2)', async () => {
    const { GET, POST } = await import('@/app/api/auth/[...all]/route');
    const { AUTH_HTTP_ALLOWLIST } = await import('@/server/auth/http-allowlist');
    const paths = new Set<string>();
    for (const ep of Object.values(getAuth().api) as Array<{ path?: unknown }>) {
      if (typeof ep?.path === 'string') paths.add(ep.path);
    }
    // Guarda do instrumento: se a enumeração quebrar, o teste não pode passar vazio.
    expect(paths.size).toBeGreaterThan(40);
    expect(paths).toContain('/organization/delete');
    expect(paths).toContain('/sign-up/email');

    const orgsBefore = await db.organization.count();
    for (const path of paths) {
      if (AUTH_HTTP_ALLOWLIST.has(path)) continue;
      const p = await POST(post(path, {}));
      expect(p.status, `POST ${path}`).toBe(404);
      const g = await GET(
        new Request(`http://localhost:3000/api/auth${path}`, {
          headers: { origin: 'http://localhost:3000' },
        }),
      );
      expect(g.status, `GET ${path}`).toBe(404);
    }
    expect(await db.organization.count()).toBe(orgsBefore);
  });

  it('password reset stays off HTTP: only the Server Actions call it (spec 6B §5.6)', async () => {
    const { GET, POST } = await import('@/app/api/auth/[...all]/route');
    const verificationsBefore = await db.verification.count();
    const request = await POST(
      post('/request-password-reset', { email: 'duda@example.com', redirectTo: '/' }),
    );
    expect(request.status).toBe(404);
    const reset = await POST(
      post('/reset-password', { token: 'abc', newPassword: 'x'.repeat(12) }),
    );
    expect(reset.status).toBe(404);
    const callback = await GET(
      new Request('http://localhost:3000/api/auth/reset-password/abc?callbackURL=/', {
        headers: { origin: 'http://localhost:3000' },
      }),
    );
    expect(callback.status).toBe(404);
    expect(await db.verification.count()).toBe(verificationsBefore);
  });

  it('allowlisted paths still reach Better Auth', async () => {
    const { GET } = await import('@/app/api/auth/[...all]/route');
    const res = await GET(new Request('http://localhost:3000/api/auth/ok'));
    expect(res.status).toBe(200);
  });

  it('allowlisted /get-session returns the signed-in user through the route', async () => {
    const { GET } = await import('@/app/api/auth/[...all]/route');
    await registerHotel({
      acceptTerms: true,
      ownerName: 'Duda Dona',
      email: 'duda@example.com',
      password: 'senha-super-segura',
      hotelName: 'Hotel Duda',
      slug: 'hotel-duda',
    });
    const signIn = await getAuth().api.signInEmail({
      body: { email: 'duda@example.com', password: 'senha-super-segura' },
      asResponse: true,
    });
    const cookie = signIn.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ');
    const res = await GET(
      new Request('http://localhost:3000/api/auth/get-session', { headers: { cookie } }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { user?: { email?: string } } | null;
    expect(body?.user?.email).toBe('duda@example.com');
  });

  it('organization deletion is disabled even server-side (C1 defence in depth)', async () => {
    const auth = getAuth();
    const h = await registerHotel({
      acceptTerms: true,
      ownerName: 'Cleo Dona',
      email: 'cleo@example.com',
      password: 'senha-super-segura',
      hotelName: 'Hotel Cleo',
      slug: 'hotel-cleo',
    });
    const signIn = await auth.handler(
      post('/sign-in/email', { email: 'cleo@example.com', password: 'senha-super-segura' }),
    );
    const cookie = signIn.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ');
    await expect(
      auth.api.deleteOrganization({
        headers: new Headers({ cookie }),
        body: { organizationId: h.tenantId },
      }),
    ).rejects.toThrow();
    expect(await db.organization.findUnique({ where: { id: h.tenantId } })).not.toBeNull();
  });
});
