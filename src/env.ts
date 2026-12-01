import { z } from 'zod';

const envSchema = z.object({
  DATABASE_URL: z.string().min(1),
  // Só o worker (pg-boss) e as migrations usam o papel owner; ele valida a presença na entrada.
  DATABASE_URL_OWNER: z.string().min(1).optional(),
  BETTER_AUTH_SECRET: z.string().min(32),
  BETTER_AUTH_URL: z.url(),
  APP_URL: z.url(),
  // Sem chave, os e-mails vão para o console (desenvolvimento e testes).
  RESEND_API_KEY: z.string().min(1).optional(),
  EMAIL_FROM: z.string().min(1).default('Phzm Hotel <nao-responda@phzm.com.br>'),
});

export type Env = z.infer<typeof envSchema>;

let cached: Env | undefined;

/**
 * Valida `process.env` no primeiro uso (preguiçoso), para importar o módulo em
 * testes ou no build sem as variáveis não lançar erro.
 */
export function getEnv(): Env {
  cached ??= envSchema.parse(process.env);
  return cached;
}
