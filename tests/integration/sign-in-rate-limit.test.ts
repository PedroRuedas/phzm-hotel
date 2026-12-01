import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Server Actions leem headers() do request; aqui o request é simulado.
const requestHeaders = new Headers({ 'x-forwarded-for': '203.0.113.7, 10.0.0.1' });
vi.mock('next/headers', () => ({ headers: async () => requestHeaders }));

import { signInAction } from '@/app/(auth)/entrar/actions';
import { getAuth } from '@/server/auth/auth';
import { db } from '@/server/db/client';

import { ownerUrl } from '../setup/db';

const RATE_LIMITED = 'Muitas tentativas. Tente novamente em alguns minutos.';

describe('signInAction com limite de tentativas', () => {
  let owner: pg.Client;
  const email = `brute-${randomUUID()}@example.com`;

  beforeAll(async () => {
    owner = new pg.Client(ownerUrl());
    await owner.connect();
  });

  afterAll(async () => {
    await owner.query(`delete from rate_limit_hit where key like $1 or key = $2`, [
      `%${email}`,
      'signin:ip:203.0.113.7',
    ]);
    await owner.end();
    await db.$disconnect();
    vi.restoreAllMocks();
  });

  it('na 6ª senha errada para o mesmo e-mail bloqueia sem chamar o Better Auth', async () => {
    const signIn = vi.spyOn(getAuth().api, 'signInEmail');
    const form = () => {
      const f = new FormData();
      f.set('email', email.toUpperCase());
      f.set('password', 'senha-errada-123');
      return f;
    };

    for (let i = 1; i <= 5; i++) {
      const state = await signInAction({ email: '' }, form());
      expect(state.error).toBe('E-mail ou senha incorretos.');
    }
    expect(signIn).toHaveBeenCalledTimes(5);

    const sixth = await signInAction({ email: '' }, form());
    expect(sixth.error).toBe(RATE_LIMITED);
    expect(signIn).toHaveBeenCalledTimes(5);

    // Chaves: e-mail em minúsculas e o primeiro IP do x-forwarded-for.
    const { rows } = await owner.query<{ key: string; n: string }>(
      `select key, count(*) n from rate_limit_hit where key in ($1, $2) group by key order by key`,
      [`signin:email:${email}`, 'signin:ip:203.0.113.7'],
    );
    expect(rows.map((r) => [r.key, Number(r.n)])).toEqual([
      [`signin:email:${email}`, 5],
      ['signin:ip:203.0.113.7', 5],
    ]);
  });
});
