import { readFileSync } from 'node:fs';
import path from 'node:path';

import { parse } from 'dotenv';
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

  it.each(['0', '-1', '2.5', 'muitos'])('recusa %j', (value) => {
    expect(() => parseEnv({ ...BASE, SIGNUP_LIMIT_PER_HOUR: value })).toThrow(ZodError);
  });

  it('em branco conta como ausente: volta ao padrão', () => {
    expect(parseEnv({ ...BASE, SIGNUP_LIMIT_PER_HOUR: '' }).SIGNUP_LIMIT_PER_HOUR).toBe(5);
  });
});

describe('variáveis opcionais em branco', () => {
  it.each(['', '   '])('RESEND_API_KEY=%j conta como ausente', (value) => {
    expect(parseEnv({ ...BASE, RESEND_API_KEY: value }).RESEND_API_KEY).toBeUndefined();
  });

  it('DATABASE_URL_OWNER em branco conta como ausente', () => {
    expect(parseEnv({ ...BASE, DATABASE_URL_OWNER: '' }).DATABASE_URL_OWNER).toBeUndefined();
  });

  it('EMAIL_FROM em branco usa o padrão', () => {
    expect(parseEnv({ ...BASE, EMAIL_FROM: '' }).EMAIL_FROM).toContain('nao-responda@');
  });

  it('obrigatória em branco continua recusada', () => {
    expect(() => parseEnv({ ...BASE, DATABASE_URL: '' })).toThrow(ZodError);
    expect(() => parseEnv({ ...BASE, BETTER_AUTH_SECRET: '  ' })).toThrow(ZodError);
  });

  it('o .env.example copiado como está é válido', () => {
    const example = readFileSync(path.resolve(__dirname, '../../.env.example'), 'utf8');
    const env = parseEnv(parse(example));
    expect(env.RESEND_API_KEY).toBeUndefined();
    expect(env.SIGNUP_LIMIT_PER_HOUR).toBe(5);
  });
});
