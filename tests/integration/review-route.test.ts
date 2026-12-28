import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { GET } from '@/app/avaliar/[tenantSlug]/route';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { db } from '@/server/db/client';

import { ownerUrl } from '../setup/db';
import { deleteTenantAsOwner } from '../setup/factories';

const REVIEW_URL = 'https://g.page/r/pousada-exemplo/review';
let owner: pg.Client;
let tenantId: string;
let slug: string;

function call(tenantSlug: string): Promise<Response> {
  return GET(new Request(`http://localhost/avaliar/${encodeURIComponent(tenantSlug)}`), {
    params: Promise.resolve({ tenantSlug }),
  });
}

async function setReview(enabled: boolean, url: string | null): Promise<void> {
  await owner.query(
    `insert into tenant_settings (tenant_id, review_enabled, review_url, updated_at)
     values ($1, $2, $3, now())
     on conflict (tenant_id) do update set review_enabled = $2, review_url = $3`,
    [tenantId, enabled, url],
  );
}

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
  const suffix = `aval-${randomUUID().slice(0, 8)}`;
  slug = `hotel-${suffix}`;
  ({ tenantId } = await registerHotel({
    acceptTerms: true,
    ownerName: 'Maria Souza',
    email: `${suffix}@example.com`,
    password: 'senha-super-segura',
    hotelName: `Pousada ${suffix}`,
    slug,
  }));
});

afterAll(async () => {
  await deleteTenantAsOwner(owner, tenantId);
  await owner.end();
  await db.$disconnect();
});

describe('GET /avaliar/<hotel>', () => {
  it('avaliação ligada com link: 302 para o link do hotel, sem cache', async () => {
    await setReview(true, REVIEW_URL);

    const res = await call(slug);

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(REVIEW_URL);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('avaliação desligada: 404', async () => {
    await setReview(false, REVIEW_URL);
    expect((await call(slug)).status).toBe(404);
  });

  it('ligada sem link: 404', async () => {
    await setReview(true, null);
    expect((await call(slug)).status).toBe(404);
  });

  it('hotel sem configurações gravadas: 404 (o padrão é desligado)', async () => {
    await owner.query('delete from tenant_settings where tenant_id = $1', [tenantId]);
    expect((await call(slug)).status).toBe(404);
  });

  it('hotel desconhecido ou slug inválido: 404', async () => {
    expect((await call(`nao-existe-${randomUUID().slice(0, 8)}`)).status).toBe(404);
    expect((await call('../../etc')).status).toBe(404);
  });
});
