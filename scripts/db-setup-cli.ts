import 'dotenv/config';

import { ensureAppLogin } from './db-setup';

/**
 * Uso: `pnpm db:setup` (lê DATABASE_URL_OWNER e APP_DB_PASSWORD do ambiente ou do .env).
 * Cria ou atualiza o login `phzm_web` com a senha dada.
 */
async function main(): Promise<void> {
  const ownerUrl = process.env.DATABASE_URL_OWNER;
  const password = process.env.APP_DB_PASSWORD;
  if (!ownerUrl) throw new Error('DATABASE_URL_OWNER não definida.');
  if (!password) throw new Error('APP_DB_PASSWORD não definida (senha do papel phzm_web).');
  await ensureAppLogin(ownerUrl, password);
  console.log('Papel phzm_web criado/atualizado. Use a mesma senha na DATABASE_URL.');
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
