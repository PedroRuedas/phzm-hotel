import { describe, expect, it } from 'vitest';
import { ZodError } from 'zod';

import { parseEnv } from '@/env';

const BASE = {
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  BETTER_AUTH_SECRET: 'x'.repeat(32),
  BETTER_AUTH_URL: 'http://localhost:3000',
  APP_URL: 'http://localhost:3000',
};

describe('SIGNUP_LIMIT_PER_HOUR', () => {
  it('padrão 5 quando ausente', () => {
    expect(parseEnv(BASE).SIGNUP_LIMIT_PER_HOUR).toBe(5);
  });

  it('aceita um inteiro positivo em texto', () => {
    expect(parseEnv({ ...BASE, SIGNUP_LIMIT_PER_HOUR: '1000' }).SIGNUP_LIMIT_PER_HOUR).toBe(1000);
  });

  it.each(['0', '-1', '2.5', 'muitos', ''])('recusa %j', (value) => {
    expect(() => parseEnv({ ...BASE, SIGNUP_LIMIT_PER_HOUR: value })).toThrow(ZodError);
  });
});
