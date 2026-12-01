import { randomUUID } from 'node:crypto';

import { afterAll, describe, expect, it } from 'vitest';

import { inviteMember } from '@/modules/invitations/invitations';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { db } from '@/server/db/client';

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

    const invitationsBefore = await db.invitation.count();
    const membersBefore = await db.member.count();

    const attempts: Array<[string, unknown, string]> = [
      [
        '/organization/invite-member',
        { email: 'x@example.com', role: 'owner', organizationId: hotel.tenantId },
        ownerCookie,
      ],
      ['/organization/accept-invitation', { invitationId }, inviteeCookie],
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
      const res = await auth.handler(post(path, body, cookie));
      expect(res.status, path).toBe(404);
    }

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

  it('sign-up over HTTP stays enabled (invited members need it)', async () => {
    const res = await getAuth().handler(
      post('/sign-up/email', {
        name: 'Convidado',
        email: 'convidado@example.com',
        password: 'senha-super-segura',
      }),
    );
    expect(res.status).toBe(200);
  });
});
