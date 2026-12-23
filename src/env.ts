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
  // Fase 6B: endereço de suporte no reply-to e no rodapé. Sem ela, o e-mail sai sem reply-to.
  EMAIL_REPLY_TO: z.email().optional(),
  // Fase 6B: '1' permite o console com NODE_ENV=production só com APP_URL local (o E2E).
  EMAIL_CONSOLE: z.enum(['1']).optional(),
  // Fase 6B: '1' acrescenta a versão `e2e` dos termos, vigente desde ontem. Só com APP_URL local.
  TERMS_E2E_VERSION: z.enum(['1']).optional(),
  // Cadastros por IP por hora. Só os testes e2e sobem (todos vêm do mesmo IP).
  SIGNUP_LIMIT_PER_HOUR: z.coerce.number().int().positive().default(5),
  // Mercado Pago (Fase 3B). Sem MP_CLIENT_ID o app se comporta como na Fase 3A.
  MP_CLIENT_ID: z.string().min(1).optional(),
  MP_CLIENT_SECRET: z.string().min(1).optional(),
  MP_WEBHOOK_SECRET: z.string().min(1).optional(),
  MP_PLATFORM_ACCESS_TOKEN: z.string().min(1).optional(),
  MP_PLATFORM_WEBHOOK_SECRET: z.string().min(1).optional(),
  // Token de teste do vendedor sandbox; só o `pnpm mp:smoke` e os testes o usam.
  MP_TEST_ACCESS_TOKEN: z.string().min(1).optional(),
  // 32 bytes em base64 (AES-256-GCM dos tokens do MP e do CPF). Gere: openssl rand -base64 32
  PAYMENTS_ENCRYPTION_KEY: z.string().min(1).optional(),
  // Fase 6B: '1' libera a ativação nova do cartão recorrente (preapproval da plataforma). Lida
  // direto do ambiente em `cardAvailable` (platform-mp.ts); aqui só documenta e valida o formato.
  MP_PLATFORM_CARD_ENABLED: z.enum(['0', '1']).optional(),
  // Fase 4 (iCal): '1' libera http e loopback no download de calendários. Só E2E e dev.
  ICAL_ALLOW_INSECURE: z.string().min(1).optional(),
  // Fase 6B (Sentry): ambiente (`production` na VM) e commit da imagem. O Sentry lê direto do
  // ambiente (sentry-env.ts); aqui só documenta e valida o formato.
  APP_ENV: z.string().min(1).optional(),
  SENTRY_RELEASE: z.string().min(1).optional(),
});

const envSchema = envObject.superRefine((env, ctx) => {
  if (!env.MP_CLIENT_ID && !env.MP_PLATFORM_ACCESS_TOKEN) return;
  if (!env.PAYMENTS_ENCRYPTION_KEY) {
    ctx.addIssue({
      code: 'custom',
      path: ['PAYMENTS_ENCRYPTION_KEY'],
      message: 'PAYMENTS_ENCRYPTION_KEY é obrigatória com MP_CLIENT_ID ou MP_PLATFORM_ACCESS_TOKEN',
    });
  } else if (
    !/^[A-Za-z0-9+/]{43}=?$/.test(env.PAYMENTS_ENCRYPTION_KEY) ||
    Buffer.from(env.PAYMENTS_ENCRYPTION_KEY, 'base64').length !== 32
  ) {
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
  const env = envSchema.parse(present);
  if (env.MP_PLATFORM_ACCESS_TOKEN && !env.MP_PLATFORM_WEBHOOK_SECRET) {
    console.warn(
      'MP_PLATFORM_ACCESS_TOKEN configurado sem MP_PLATFORM_WEBHOOK_SECRET; o webhook da plataforma não está configurado.',
    );
  }
  return env;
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

/**
 * `ICAL_ALLOW_INSECURE=1` vale fora de produção, ou em produção só com `APP_URL` local (o
 * build de produção que o E2E sobe). Num endereço público é ignorada: o download dos
 * calendários fica sempre restrito a https e a IPs públicos. Mesma regra do `MP_FAKE`.
 */
export function icalInsecureAllowed(
  raw: Record<string, string | undefined> = process.env,
): boolean {
  if (raw.ICAL_ALLOW_INSECURE?.trim() !== '1') return false;
  if (raw.NODE_ENV !== 'production') return true;
  try {
    return LOCAL_HOSTS.has(new URL(raw.APP_URL?.trim() ?? '').hostname);
  } catch {
    return false;
  }
}
