import { readFileSync } from 'node:fs';
import path from 'node:path';

import { parse } from 'dotenv';
import { describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';

import { icalInsecureAllowed, parseEnv } from '@/env';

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

describe('Mercado Pago', () => {
  const KEY = Buffer.alloc(32, 7).toString('base64');

  it('sem MP_CLIENT_ID não exige a chave de cifra', () => {
    expect(parseEnv(BASE).PAYMENTS_ENCRYPTION_KEY).toBeUndefined();
  });

  it('com MP_CLIENT_ID exige PAYMENTS_ENCRYPTION_KEY', () => {
    expect(() => parseEnv({ ...BASE, MP_CLIENT_ID: '123' })).toThrow(ZodError);
    expect(() => parseEnv({ ...BASE, MP_CLIENT_ID: '123', PAYMENTS_ENCRYPTION_KEY: '' })).toThrow(
      ZodError,
    );
  });

  it('a chave precisa ter 32 bytes em base64', () => {
    const short = Buffer.alloc(16, 1).toString('base64');
    expect(() =>
      parseEnv({ ...BASE, MP_CLIENT_ID: '123', PAYMENTS_ENCRYPTION_KEY: short }),
    ).toThrow(ZodError);
  });

  it('aceita o conjunto completo e as opcionais', () => {
    const env = parseEnv({
      ...BASE,
      MP_CLIENT_ID: '123',
      MP_CLIENT_SECRET: 's',
      MP_WEBHOOK_SECRET: 'w',
      MP_TEST_ACCESS_TOKEN: 't',
      PAYMENTS_ENCRYPTION_KEY: KEY,
    });
    expect(env.MP_CLIENT_ID).toBe('123');
    expect(env.MP_TEST_ACCESS_TOKEN).toBe('t');
  });

  it('token da plataforma exige chave de cifra válida independentemente do OAuth', () => {
    for (const key of [undefined, '', Buffer.alloc(31).toString('base64'), KEY + '!']) {
      expect(() =>
        parseEnv({
          ...BASE,
          MP_PLATFORM_ACCESS_TOKEN: 'secret-token',
          PAYMENTS_ENCRYPTION_KEY: key,
        }),
      ).toThrow(ZodError);
    }
    const blank = parseEnv({
      ...BASE,
      MP_PLATFORM_ACCESS_TOKEN: '',
      MP_PLATFORM_WEBHOOK_SECRET: '',
    });
    expect(blank.MP_PLATFORM_ACCESS_TOKEN).toBeUndefined();
    expect(blank.MP_PLATFORM_WEBHOOK_SECRET).toBeUndefined();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const env = parseEnv({
        ...BASE,
        MP_PLATFORM_ACCESS_TOKEN: 'secret-token',
        PAYMENTS_ENCRYPTION_KEY: KEY,
      });
      expect(env.MP_PLATFORM_ACCESS_TOKEN).toBe('secret-token');
      expect(env.MP_PLATFORM_WEBHOOK_SECRET).toBeUndefined();
      expect(warn).toHaveBeenCalledOnce();
      expect(warn.mock.calls[0]![0]).toContain('MP_PLATFORM_WEBHOOK_SECRET');
      expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-token');
      warn.mockClear();
      expect(
        parseEnv({
          ...BASE,
          MP_PLATFORM_ACCESS_TOKEN: 'secret-token',
          MP_PLATFORM_WEBHOOK_SECRET: 'secret-webhook',
          PAYMENTS_ENCRYPTION_KEY: KEY,
        }).MP_PLATFORM_WEBHOOK_SECRET,
      ).toBe('secret-webhook');
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('MP_CLIENT_ID em branco conta como ausente', () => {
    expect(parseEnv({ ...BASE, MP_CLIENT_ID: '' }).MP_CLIENT_ID).toBeUndefined();
  });
});

describe('icalInsecureAllowed (ICAL_ALLOW_INSECURE)', () => {
  it('fora de produção, vale com a flag', () => {
    expect(icalInsecureAllowed({ NODE_ENV: 'test', ICAL_ALLOW_INSECURE: '1' })).toBe(true);
    expect(icalInsecureAllowed({ NODE_ENV: 'development', ICAL_ALLOW_INSECURE: '1' })).toBe(true);
  });

  it('sem a flag, nunca', () => {
    expect(icalInsecureAllowed({ NODE_ENV: 'test' })).toBe(false);
    expect(icalInsecureAllowed({ NODE_ENV: 'test', ICAL_ALLOW_INSECURE: '0' })).toBe(false);
  });

  it('em produção com APP_URL público, a flag é ignorada', () => {
    expect(
      icalInsecureAllowed({
        NODE_ENV: 'production',
        ICAL_ALLOW_INSECURE: '1',
        APP_URL: 'https://app.phzm.com.br',
      }),
    ).toBe(false);
  });

  it('em produção com APP_URL local (build do E2E), vale', () => {
    expect(
      icalInsecureAllowed({
        NODE_ENV: 'production',
        ICAL_ALLOW_INSECURE: '1',
        APP_URL: 'http://localhost:3100',
      }),
    ).toBe(true);
  });
});

describe('EMAIL_REPLY_TO e EMAIL_CONSOLE', () => {
  it('EMAIL_REPLY_TO aceita um e-mail', () => {
    expect(parseEnv({ ...BASE, EMAIL_REPLY_TO: 'suporte@phzm.com.br' }).EMAIL_REPLY_TO).toBe(
      'suporte@phzm.com.br',
    );
  });

  it('EMAIL_REPLY_TO que não é e-mail é recusado', () => {
    expect(() => parseEnv({ ...BASE, EMAIL_REPLY_TO: 'nao-email' })).toThrow(ZodError);
  });

  it('EMAIL_REPLY_TO em branco conta como ausente', () => {
    expect(parseEnv({ ...BASE, EMAIL_REPLY_TO: '' }).EMAIL_REPLY_TO).toBeUndefined();
  });

  it('EMAIL_CONSOLE só aceita 1', () => {
    expect(parseEnv({ ...BASE, EMAIL_CONSOLE: '1' }).EMAIL_CONSOLE).toBe('1');
    expect(() => parseEnv({ ...BASE, EMAIL_CONSOLE: 'sim' })).toThrow(ZodError);
  });
});
