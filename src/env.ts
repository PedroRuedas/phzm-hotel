import { z } from 'zod';

const envSchema = z.object({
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
});

export type Env = z.infer<typeof envSchema>;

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
