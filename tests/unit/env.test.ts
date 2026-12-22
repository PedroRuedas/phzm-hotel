import { readFileSync } from 'node:fs';
import path from 'node:path';

import { parse } from 'dotenv';
import { describe, expect, it } from 'vitest';
import { ZodError } from 'zod';

import { appUrlIsLocal, fakeAllowed, icalInsecureAllowed, parseEnv } from '@/env';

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

describe('Fase 5B: WhatsApp, FNRH e storage', () => {
  const KEY = Buffer.alloc(32, 7).toString('base64');

  it('WHATSAPP_PHONE_NUMBER_ID sozinho: erro que nomeia as três que faltam', () => {
    let error: unknown;
    try {
      parseEnv({ ...BASE, WHATSAPP_PHONE_NUMBER_ID: '123', PAYMENTS_ENCRYPTION_KEY: KEY });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ZodError);
    const paths = (error as ZodError).issues.map((issue) => issue.path.join('.'));
    expect(paths).toEqual(
      expect.arrayContaining([
        'WHATSAPP_ACCESS_TOKEN',
        'WHATSAPP_APP_SECRET',
        'WHATSAPP_VERIFY_TOKEN',
      ]),
    );
    expect(paths).not.toContain('WHATSAPP_PHONE_NUMBER_ID');
  });

  it('o grupo completo do WhatsApp é aceito com a chave de cifra', () => {
    const env = parseEnv({
      ...BASE,
      WHATSAPP_PHONE_NUMBER_ID: '123',
      WHATSAPP_ACCESS_TOKEN: 't',
      WHATSAPP_APP_SECRET: 's',
      WHATSAPP_VERIFY_TOKEN: 'v',
      PAYMENTS_ENCRYPTION_KEY: KEY,
    });
    expect(env.WHATSAPP_PHONE_NUMBER_ID).toBe('123');
  });

  it('o WhatsApp ligado sem a chave de cifra é recusado', () => {
    expect(() =>
      parseEnv({
        ...BASE,
        WHATSAPP_PHONE_NUMBER_ID: '123',
        WHATSAPP_ACCESS_TOKEN: 't',
        WHATSAPP_APP_SECRET: 's',
        WHATSAPP_VERIFY_TOKEN: 'v',
      }),
    ).toThrow(ZodError);
  });

  it('todas as variáveis novas em branco contam como ausentes', () => {
    const env = parseEnv({
      ...BASE,
      WHATSAPP_PHONE_NUMBER_ID: '',
      WHATSAPP_ACCESS_TOKEN: '',
      WHATSAPP_APP_SECRET: '',
      WHATSAPP_VERIFY_TOKEN: '',
      FNRH_BASE_URL: '',
      S3_ENDPOINT: '',
      S3_BUCKET: '',
      S3_ACCESS_KEY_ID: '',
      S3_SECRET_ACCESS_KEY: '',
    });
    expect(env.WHATSAPP_PHONE_NUMBER_ID).toBeUndefined();
    expect(env.FNRH_BASE_URL).toBeUndefined();
    expect(env.S3_BUCKET).toBeUndefined();
  });

  it('WHATSAPP_FAKE=1 com WHATSAPP_APP_SECRET sozinho é aceito', () => {
    const env = parseEnv({
      ...BASE,
      WHATSAPP_FAKE: '1',
      WHATSAPP_APP_SECRET: 's',
      PAYMENTS_ENCRYPTION_KEY: KEY,
    });
    expect(env.WHATSAPP_APP_SECRET).toBe('s');
  });

  it('WHATSAPP_APP_SECRET sozinho, sem o fake, é recusado', () => {
    expect(() =>
      parseEnv({ ...BASE, WHATSAPP_APP_SECRET: 's', PAYMENTS_ENCRYPTION_KEY: KEY }),
    ).toThrow(ZodError);
  });

  it('STORAGE_DRIVER=s3 sem S3_BUCKET é recusado', () => {
    expect(() =>
      parseEnv({
        ...BASE,
        STORAGE_DRIVER: 's3',
        S3_ENDPOINT: 'https://r2.example.com',
        S3_ACCESS_KEY_ID: 'a',
        S3_SECRET_ACCESS_KEY: 'b',
        PAYMENTS_ENCRYPTION_KEY: KEY,
      }),
    ).toThrow(ZodError);
  });

  it('STORAGE_DRIVER=s3 com as quatro S3_* é aceito', () => {
    const env = parseEnv({
      ...BASE,
      STORAGE_DRIVER: 's3',
      S3_ENDPOINT: 'https://r2.example.com',
      S3_BUCKET: 'docs',
      S3_ACCESS_KEY_ID: 'a',
      S3_SECRET_ACCESS_KEY: 'b',
      PAYMENTS_ENCRYPTION_KEY: KEY,
    });
    expect(env.STORAGE_DRIVER).toBe('s3');
  });

  it('STORAGE_DRIVER=disk sem PAYMENTS_ENCRYPTION_KEY é recusado', () => {
    expect(() => parseEnv({ ...BASE, STORAGE_DRIVER: 'disk' })).toThrow(ZodError);
    expect(
      parseEnv({ ...BASE, STORAGE_DRIVER: 'disk', PAYMENTS_ENCRYPTION_KEY: KEY }),
    ).toMatchObject({ STORAGE_DRIVER: 'disk' });
  });

  it('FNRH_BASE_URL exige https e a chave de cifra', () => {
    expect(() =>
      parseEnv({ ...BASE, FNRH_BASE_URL: 'http://fnrh.example.com', PAYMENTS_ENCRYPTION_KEY: KEY }),
    ).toThrow(ZodError);
    expect(() => parseEnv({ ...BASE, FNRH_BASE_URL: 'https://fnrh.example.com' })).toThrow(
      ZodError,
    );
    expect(
      parseEnv({ ...BASE, FNRH_BASE_URL: 'https://fnrh.example.com', PAYMENTS_ENCRYPTION_KEY: KEY })
        .FNRH_BASE_URL,
    ).toBe('https://fnrh.example.com');
  });

  it('WHATSAPP_GRAPH_VERSION recusa formato fora de vN.N', () => {
    expect(() => parseEnv({ ...BASE, WHATSAPP_GRAPH_VERSION: '25' })).toThrow(ZodError);
    expect(parseEnv({ ...BASE, WHATSAPP_GRAPH_VERSION: 'v26.0' }).WHATSAPP_GRAPH_VERSION).toBe(
      'v26.0',
    );
  });

  it('padrões: WHATSAPP_GRAPH_VERSION, STORAGE_DIR e S3_REGION', () => {
    const env = parseEnv(BASE);
    expect(env.WHATSAPP_GRAPH_VERSION).toBe('v25.0');
    expect(env.STORAGE_DIR).toBe('/data/uploads');
    expect(env.S3_REGION).toBe('auto');
  });
});

describe('fakeAllowed e appUrlIsLocal', () => {
  it('em produção com APP_URL público, o fake é ignorado', () => {
    expect(
      fakeAllowed('STORAGE_FAKE', {
        NODE_ENV: 'production',
        STORAGE_FAKE: '1',
        APP_URL: 'https://x.com.br',
      }),
    ).toBe(false);
  });

  it('em produção com APP_URL local (build do E2E), vale', () => {
    expect(
      fakeAllowed('STORAGE_FAKE', {
        NODE_ENV: 'production',
        STORAGE_FAKE: '1',
        APP_URL: 'http://localhost:3100',
      }),
    ).toBe(true);
  });

  it('fora de produção vale com a flag; sem ela, nunca', () => {
    expect(fakeAllowed('FNRH_FAKE', { NODE_ENV: 'test', FNRH_FAKE: '1' })).toBe(true);
    expect(fakeAllowed('FNRH_FAKE', { NODE_ENV: 'test' })).toBe(false);
    expect(fakeAllowed('WHATSAPP_FAKE', { NODE_ENV: 'test', WHATSAPP_FAKE: '0' })).toBe(false);
  });

  it('lê o process.env a cada chamada', () => {
    const previous = process.env.MP_FAKE;
    try {
      process.env.MP_FAKE = '1';
      expect(fakeAllowed('MP_FAKE')).toBe(true);
      delete process.env.MP_FAKE;
      expect(fakeAllowed('MP_FAKE')).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.MP_FAKE;
      else process.env.MP_FAKE = previous;
    }
  });

  it('appUrlIsLocal reconhece localhost, 127.0.0.1 e [::1]', () => {
    expect(appUrlIsLocal({ APP_URL: 'http://localhost:3100' })).toBe(true);
    expect(appUrlIsLocal({ APP_URL: 'http://127.0.0.1:3000' })).toBe(true);
    expect(appUrlIsLocal({ APP_URL: 'http://[::1]:3000' })).toBe(true);
    expect(appUrlIsLocal({ APP_URL: 'https://app.phzm.com.br' })).toBe(false);
    expect(appUrlIsLocal({ APP_URL: 'não é url' })).toBe(false);
    expect(appUrlIsLocal({})).toBe(false);
  });
});
