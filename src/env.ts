import { z } from 'zod';

const envObject = z.object({
  DATABASE_URL: z.url(),
  // Só o worker (pg-boss) e as migrations usam o papel owner; ele valida a presença na entrada.
  DATABASE_URL_OWNER: z.url().optional(),
  BETTER_AUTH_SECRET: z.string().min(32),
  BETTER_AUTH_URL: z.url(),
  APP_URL: z.url(),
  // Sem chave, os e-mails vão para o console (desenvolvimento e testes).
  RESEND_API_KEY: z.string().min(1).optional(),
  EMAIL_FROM: z.string().min(1).default('Phzm Hotel <nao-responda@phzm.com.br>'),
  // Cadastros por IP por hora. Só os testes e2e sobem (todos vêm do mesmo IP).
  SIGNUP_LIMIT_PER_HOUR: z.coerce.number().int().positive().default(5),
  // Mercado Pago (Fase 3B). Sem MP_CLIENT_ID o app se comporta como na Fase 3A.
  MP_CLIENT_ID: z.string().min(1).optional(),
  MP_CLIENT_SECRET: z.string().min(1).optional(),
  MP_WEBHOOK_SECRET: z.string().min(1).optional(),
  // Token de teste do vendedor sandbox; só o `pnpm mp:smoke` e os testes o usam.
  MP_TEST_ACCESS_TOKEN: z.string().min(1).optional(),
  // 32 bytes em base64 (AES-256-GCM dos tokens do MP e do CPF). Gere: openssl rand -base64 32
  PAYMENTS_ENCRYPTION_KEY: z.string().min(1).optional(),
  // Fase 4 (iCal): '1' libera http e loopback no download de calendários. Só E2E e dev.
  ICAL_ALLOW_INSECURE: z.string().min(1).optional(),
  // Fase 5B: número do Phzm na WhatsApp Cloud API (as quatro credenciais, todas ou nenhuma).
  WHATSAPP_PHONE_NUMBER_ID: z.string().min(1).optional(),
  WHATSAPP_ACCESS_TOKEN: z.string().min(1).optional(),
  WHATSAPP_APP_SECRET: z.string().min(1).optional(),
  WHATSAPP_VERIFY_TOKEN: z.string().min(1).optional(),
  WHATSAPP_GRAPH_VERSION: z
    .string()
    .regex(/^v\d+\.\d+$/)
    .default('v25.0'),
  // '1' liga o cliente falso (mesma trava de produção do MP_FAKE). Com ele, o
  // WHATSAPP_APP_SECRET pode vir sozinho, para o E2E assinar o webhook.
  WHATSAPP_FAKE: z.string().min(1).optional(),
  // Fase 5B: URL base da API da FNRH (homologação ou produção). Ausente = FNRH desligada.
  FNRH_BASE_URL: z.url({ protocol: /^https$/ }).optional(),
  FNRH_FAKE: z.string().min(1).optional(),
  // Fase 5B: onde ficam as fotos de documento. Ausente = documentos desligados.
  STORAGE_DRIVER: z.enum(['disk', 's3']).optional(),
  STORAGE_DIR: z.string().min(1).default('/data/uploads'),
  S3_ENDPOINT: z.url().optional(),
  S3_BUCKET: z.string().min(1).optional(),
  S3_ACCESS_KEY_ID: z.string().min(1).optional(),
  S3_SECRET_ACCESS_KEY: z.string().min(1).optional(),
  S3_REGION: z.string().min(1).default('auto'),
  STORAGE_FAKE: z.string().min(1).optional(),
});

const WHATSAPP_CREDENTIALS = [
  'WHATSAPP_PHONE_NUMBER_ID',
  'WHATSAPP_ACCESS_TOKEN',
  'WHATSAPP_APP_SECRET',
  'WHATSAPP_VERIFY_TOKEN',
] as const;

const S3_CREDENTIALS = [
  'S3_ENDPOINT',
  'S3_BUCKET',
  'S3_ACCESS_KEY_ID',
  'S3_SECRET_ACCESS_KEY',
] as const;

const envSchema = envObject.superRefine((env, ctx) => {
  // WhatsApp: as quatro credenciais juntas. Com o fake, o segredo do app pode vir sozinho.
  const waPresent = WHATSAPP_CREDENTIALS.filter((name) => env[name] !== undefined);
  const waFake = env.WHATSAPP_FAKE === '1';
  const secretAloneWithFake =
    waFake && waPresent.length === 1 && waPresent[0] === 'WHATSAPP_APP_SECRET';
  if (
    waPresent.length > 0 &&
    waPresent.length < WHATSAPP_CREDENTIALS.length &&
    !secretAloneWithFake
  ) {
    for (const name of WHATSAPP_CREDENTIALS) {
      if (env[name] !== undefined) continue;
      ctx.addIssue({
        code: 'custom',
        path: [name],
        message: `${name} é obrigatória com as outras credenciais do WhatsApp (todas ou nenhuma)`,
      });
    }
  }

  if (env.STORAGE_DRIVER === 's3') {
    for (const name of S3_CREDENTIALS) {
      if (env[name] !== undefined) continue;
      ctx.addIssue({
        code: 'custom',
        path: [name],
        message: `${name} é obrigatória com STORAGE_DRIVER=s3`,
      });
    }
  }

  // Tudo o que guarda dado de hóspede ou credencial cifra com a mesma chave do Mercado Pago.
  const needsKey: string[] = [];
  if (env.MP_CLIENT_ID) needsKey.push('MP_CLIENT_ID');
  if (waPresent.length > 0 || waFake) needsKey.push('WhatsApp');
  if (env.FNRH_BASE_URL || env.FNRH_FAKE === '1') needsKey.push('FNRH');
  if (env.STORAGE_DRIVER || env.STORAGE_FAKE === '1') needsKey.push('documentos');
  if (needsKey.length === 0) return;
  if (!env.PAYMENTS_ENCRYPTION_KEY) {
    ctx.addIssue({
      code: 'custom',
      path: ['PAYMENTS_ENCRYPTION_KEY'],
      message: `PAYMENTS_ENCRYPTION_KEY é obrigatória com ${needsKey.join(', ')}`,
    });
  } else if (Buffer.from(env.PAYMENTS_ENCRYPTION_KEY, 'base64').length !== 32) {
    ctx.addIssue({
      code: 'custom',
      path: ['PAYMENTS_ENCRYPTION_KEY'],
      message: 'PAYMENTS_ENCRYPTION_KEY deve ter 32 bytes em base64',
    });
  }
});

export type Env = z.infer<typeof envObject>;

let cached: Env | undefined;

/**
 * Valida um conjunto de variáveis (o `getEnv` passa o `process.env`). Valor em branco
 * (`RESEND_API_KEY=` copiado do `.env.example`) conta como ausente: a opcional fica
 * `undefined` ou com o padrão, e a obrigatória continua recusada.
 */
export function parseEnv(raw: Record<string, string | undefined>): Env {
  const present = Object.fromEntries(
    Object.entries(raw).filter(([, value]) => value !== undefined && value.trim() !== ''),
  );
  return envSchema.parse(present);
}

/**
 * Valida `process.env` no primeiro uso (preguiçoso), para importar o módulo em
 * testes ou no build sem as variáveis não lançar erro.
 */
export function getEnv(): Env {
  cached ??= parseEnv(process.env);
  return cached;
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

type RawEnv = Record<string, string | undefined>;

/**
 * `APP_URL` aponta para esta máquina (o `next start` do E2E roda com NODE_ENV=production).
 * Lê o `process.env` a cada chamada, para os testes ligarem e desligarem.
 */
export function appUrlIsLocal(raw: RawEnv = process.env): boolean {
  const url = raw.APP_URL?.trim();
  if (!url) return false;
  try {
    return LOCAL_HOSTS.has(new URL(url).hostname);
  } catch {
    return false;
  }
}

/** Flag `'1'` que só vale fora de produção, ou em produção com `APP_URL` local. */
function devFlagAllowed(name: string, raw: RawEnv): boolean {
  if (raw[name]?.trim() !== '1') return false;
  if (raw.NODE_ENV !== 'production') return true;
  return appUrlIsLocal(raw);
}

/**
 * A trava única dos clientes falsos (Mercado Pago, storage, WhatsApp, FNRH): a flag vale
 * `'1'` e o app não está no ar de verdade (fora de produção, ou em produção só com `APP_URL`
 * local, o build de produção que o E2E sobe). Num endereço público a flag é ignorada.
 */
export function fakeAllowed(
  flag: 'MP_FAKE' | 'STORAGE_FAKE' | 'WHATSAPP_FAKE' | 'FNRH_FAKE',
  raw: RawEnv = process.env,
): boolean {
  return devFlagAllowed(flag, raw);
}

/**
 * `ICAL_ALLOW_INSECURE=1` vale fora de produção, ou em produção só com `APP_URL` local (o
 * build de produção que o E2E sobe). Num endereço público é ignorada: o download dos
 * calendários fica sempre restrito a https e a IPs públicos. Mesma trava dos fakes.
 */
export function icalInsecureAllowed(raw: RawEnv = process.env): boolean {
  return devFlagAllowed('ICAL_ALLOW_INSECURE', raw);
}
