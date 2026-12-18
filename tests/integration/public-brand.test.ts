import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Server Actions leem headers() do request; aqui o request é simulado.
const requestHeaders = new Headers({ 'x-forwarded-for': '198.51.100.77' });
vi.mock('next/headers', () => ({ headers: async () => requestHeaders }));

import { signInAction } from '@/app/(auth)/entrar/actions';
import { hotelLider } from '@/brands/hotel-lider/brand';
import { getPublicBrand } from '@/modules/tenants/public-brand';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { db } from '@/server/db/client';

import { ownerUrl } from '../setup/db';
import { createTenantAsOwner, deleteTenantBySlugAsOwner } from '../setup/factories';

/** redirect() do Next lança um erro cujo digest carrega o destino. */
async function redirectTarget(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    const digest = (error as { digest?: string }).digest ?? '';
    if (digest.startsWith('NEXT_REDIRECT')) return digest.split(';')[2] ?? '';
    throw error;
  }
  throw new Error('esperava redirect');
}

const PASSWORD = 'senha-super-segura';

describe('getPublicBrand (login com a marca do hotel, sem sessão)', () => {
  const tag = randomUUID().slice(0, 8);
  const branded = `lider-${tag}`;
  const plain = `simples-${tag}`;
  const unknownKey = `chave-velha-${tag}`;
  const email = `marca-publica-${tag}@example.com`;
  let owner: pg.Client;

  beforeAll(async () => {
    owner = new pg.Client(ownerUrl());
    await owner.connect();
    await registerHotel({
      acceptTerms: true,
      ownerName: 'Dono do Líder',
      email,
      password: PASSWORD,
      hotelName: `Hotel Líder ${tag}`,
      slug: branded,
    });
    await createTenantAsOwner(owner, { slug: plain });
    await createTenantAsOwner(owner, { slug: unknownKey });
    for (const [slug, key] of [
      [branded, hotelLider.key],
      [unknownKey, 'marca-que-nao-existe'],
    ] as const) {
      // Direto pelo owner: o teste do escritor (`setTenantBrand`) fica em tenant-brand.test.ts.
      await owner.query('begin');
      const id = (await owner.query('select id from organization where slug = $1', [slug])).rows[0]
        .id as string;
      await owner.query(`select set_config('app.tenant_id', $1, true)`, [id]);
      await owner.query('update tenant set brand_key = $2 where id = $1', [id, key]);
      await owner.query('commit');
    }
  });

  afterAll(async () => {
    for (const slug of [branded, plain, unknownKey]) await deleteTenantBySlugAsOwner(owner, slug);
    await owner.query('delete from "user" where email = $1', [email]);
    await owner.query(`delete from rate_limit_hit where key like $1 or key = $2`, [
      `%${email}`,
      'signin:ip:198.51.100.77',
    ]);
    await owner.end();
    await db.$disconnect();
  });

  it('hotel com marca: devolve só o nome e a marca', async () => {
    const result = await getPublicBrand(branded);
    expect(result).not.toBeNull();
    expect(Object.keys(result!).sort()).toEqual(['brand', 'tenantName']);
    expect(result!.tenantName).toBe(`Hotel Líder ${tag}`);
    expect(result!.brand.key).toBe(hotelLider.key);
  });

  it('sem marca, slug inexistente e chave desconhecida dão o mesmo null', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const results = await Promise.all([
      getPublicBrand(plain),
      getPublicBrand(`nao-existe-${tag}`),
      getPublicBrand(unknownKey),
    ]);
    expect(results).toEqual([null, null, null]);
    warn.mockRestore();
  });

  it('slug fora do formato devolve null sem consultar o banco', async () => {
    // `db` é um Proxy preguiçoso; o espião vai no client real que ele embrulha (já criado
    // pelos testes anteriores).
    const client = (globalThis as { __phzmDb?: typeof db }).__phzmDb!;
    const query = vi.spyOn(client, '$queryRaw');
    for (const bad of ['', 'Hotel-Lider', '../etc', 'a'.repeat(49), "x' or 1=1 --", 'a--b']) {
      expect(await getPublicBrand(bad)).toBeNull();
    }
    expect(query).not.toHaveBeenCalled();
    query.mockRestore();
  });

  describe('signInAction vindo do login do hotel', () => {
    const form = (tenant: string, next?: string) => {
      const f = new FormData();
      f.set('email', email);
      f.set('password', PASSWORD);
      f.set('tenant', tenant);
      if (next) f.set('next', next);
      return f;
    };
    let second: string;

    beforeAll(async () => {
      // Segundo hotel do mesmo dono, criado depois: o destino padrão seria o primeiro.
      second = `segundo-${tag}`;
      const { id } = await createTenantAsOwner(owner, { slug: second });
      const user = await owner.query<{ id: string }>('select id from "user" where email = $1', [
        email,
      ]);
      await owner.query(
        `insert into member (id, organization_id, user_id, role, created_at)
         values ($1, $2, $3, 'owner', now() + interval '1 minute')`,
        [randomUUID(), id, user.rows[0]!.id],
      );
    });

    afterAll(async () => {
      await deleteTenantBySlugAsOwner(owner, second);
    });

    it('membro do hotel: vai para /<slug> do hotel do login', async () => {
      expect(await redirectTarget(() => signInAction({ email: '' }, form(second)))).toBe(
        `/${second}`,
      );
    });

    it('não membro, slug inválido ou caminho externo: segue o destino normal', async () => {
      for (const tenant of [plain, '//evil.example', 'https://evil.example', '../x']) {
        expect(await redirectTarget(() => signInAction({ email: '' }, form(tenant)))).toBe(
          `/${branded}`,
        );
      }
    });
  });
});
