import { afterAll, describe, expect, it } from 'vitest';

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
