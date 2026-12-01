import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db } from '@/server/db/client';
import { consumeRateLimit } from '@/server/security/rate-limit';

import { ownerUrl } from '../setup/db';

describe('consumeRateLimit (Postgres)', () => {
  let owner: pg.Client;
  const keys: string[] = [];
  const key = (tag: string) => {
    const k = `test:${tag}:${randomUUID()}`;
    keys.push(k);
    return k;
  };

  beforeAll(async () => {
    owner = new pg.Client(ownerUrl());
    await owner.connect();
  });

  afterAll(async () => {
    await owner.query('delete from rate_limit_hit where key = any($1)', [keys]);
    await owner.end();
    await db.$disconnect();
  });

  it('permite até o limite e então bloqueia, com retryAfter', async () => {
    const k = key('limit');
    const now = new Date('2026-12-01T12:00:00Z');
    for (let i = 0; i < 3; i++) {
      expect(await consumeRateLimit(k, 3, 60, now)).toEqual({
        allowed: true,
        retryAfterSeconds: 0,
      });
    }
    const blocked = await consumeRateLimit(k, 3, 60, new Date(now.getTime() + 10_000));
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBe(50);
    // A tentativa bloqueada não grava hit.
    const { rows } = await owner.query<{ n: string }>(
      'select count(*) n from rate_limit_hit where key = $1',
      [k],
    );
    expect(Number(rows[0]!.n)).toBe(3);
  });

  it('chaves diferentes não se afetam', async () => {
    const a = key('a');
    const b = key('b');
    const now = new Date('2026-12-01T12:00:00Z');
    await consumeRateLimit(a, 1, 60, now);
    expect((await consumeRateLimit(a, 1, 60, now)).allowed).toBe(false);
    expect((await consumeRateLimit(b, 1, 60, now)).allowed).toBe(true);
  });

  it('hits fora da janela expiram', async () => {
    const k = key('window');
    const t0 = new Date('2026-12-01T12:00:00Z');
    await consumeRateLimit(k, 2, 60, t0);
    await consumeRateLimit(k, 2, 60, t0);
    expect((await consumeRateLimit(k, 2, 60, new Date(t0.getTime() + 59_000))).allowed).toBe(false);
    expect((await consumeRateLimit(k, 2, 60, new Date(t0.getTime() + 61_000))).allowed).toBe(true);
  });

  it('chamadas concorrentes nunca passam do limite', async () => {
    const k = key('concurrent');
    const now = new Date('2026-12-01T12:00:00Z');
    const results = await Promise.all(
      Array.from({ length: 10 }, () => consumeRateLimit(k, 5, 60, now)),
    );
    expect(results.filter((r) => r.allowed)).toHaveLength(5);
    const { rows } = await owner.query<{ n: string }>(
      'select count(*) n from rate_limit_hit where key = $1',
      [k],
    );
    expect(Number(rows[0]!.n)).toBe(5);
  });
});
