import { z } from 'zod';

const envSchema = z.object({
  DATABASE_URL: z.string().min(1),
  DATABASE_URL_OWNER: z.string().min(1),
  BETTER_AUTH_SECRET: z.string().min(32),
  BETTER_AUTH_URL: z.url(),
  APP_URL: z.url(),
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
