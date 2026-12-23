import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const requestHeaders = new Headers({ 'x-forwarded-for': '198.51.100.23' });
vi.mock('next/headers', () => ({ headers: async () => requestHeaders }));

import { signupAction } from '@/app/(auth)/cadastro/actions';
import { getAuth } from '@/server/auth/auth';
import { db } from '@/server/db/client';

import { ownerUrl } from '../setup/db';
import { deleteTenantBySlugAsOwner } from '../setup/factories';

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

describe('signupAction', () => {
  let owner: pg.Client;
  const tag = randomUUID().slice(0, 8);
  const email = `signup-${tag}@example.com`;
  const slug = `pousada-${tag}`;

  beforeAll(async () => {
    owner = new pg.Client(ownerUrl());
    await owner.connect();
  });

  afterAll(async () => {
    await deleteTenantBySlugAsOwner(owner, slug);
    await owner.query('delete from "user" where email = $1', [email]);
    await owner.query(`delete from rate_limit_hit where key in ($1, $2, $3)`, [
      'signup:ip:198.51.100.23',
      `signin:email:${email}`,
      'signin:ip:198.51.100.23',
    ]);
    await owner.end();
    await db.$disconnect();
    vi.restoreAllMocks();
  });

  it('se o login automático falhar após criar a conta, manda para /entrar com aviso', async () => {
    vi.spyOn(getAuth().api, 'signInEmail').mockRejectedValueOnce(new Error('falha simulada'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const form = new FormData();
    form.set('ownerName', 'Clara Menezes');
    form.set('email', email);
    form.set('password', 'senha-forte-123');
    form.set('hotelName', `Pousada ${tag}`);
    form.set('acceptTerms', 'on');

    const target = await redirectTarget(() => signupAction({ fieldErrors: {} }, form));
    expect(target).toBe('/entrar?conta-criada=1');
    const { rows } = await owner.query('select 1 from organization where slug = $1', [slug]);
    expect(rows).toHaveLength(1);
  });

  it('sem marcar o aceite dos termos devolve o erro no campo e não cria o hotel', async () => {
    const form = new FormData();
    form.set('ownerName', 'Clara Menezes');
    form.set('email', `sem-aceite-${tag}@example.com`);
    form.set('password', 'senha-forte-123');
    form.set('hotelName', 'Pousada Sem Aceite');
    const state = await signupAction({ fieldErrors: {} }, form);
    expect(state.fieldErrors.acceptTerms).toMatch(/Termos de uso/);
    const { rows } = await owner.query(
      "select 1 from organization where slug = 'pousada-sem-aceite'",
    );
    expect(rows).toHaveLength(0);
  });

  it('no aviso, manda a versão anunciada exibida e grava o aceite das duas', async () => {
    const upcomingSlug = `aviso-${tag}`;
    const upcomingEmail = `aviso-${tag}@example.com`;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-28T12:00:00Z'));
    try {
      const form = new FormData();
      form.set('ownerName', 'Clara Menezes');
      form.set('email', upcomingEmail);
      form.set('password', 'senha-forte-123');
      form.set('hotelName', `Pousada Aviso ${tag}`);
      form.set('slug', upcomingSlug);
      form.set('acceptTerms', 'on');
      form.set('upcomingTermsVersion', '2026-12-22');
      await redirectTarget(() => signupAction({ fieldErrors: {} }, form));
      const { rows } = await owner.query<{ version: string }>(
        `select t.version from terms_acceptance t join organization o on o.id = t.tenant_id
          where o.slug = $1 order by t.version`,
        [upcomingSlug],
      );
      expect(rows.map((r) => r.version)).toEqual(['2026-12-18', '2026-12-22']);
    } finally {
      vi.useRealTimers();
      await deleteTenantBySlugAsOwner(owner, upcomingSlug);
      await owner.query('delete from "user" where email = $1', [upcomingEmail]);
      await owner.query('delete from rate_limit_hit where key = $1', [
        `signin:email:${upcomingEmail}`,
      ]);
    }
  });
});
