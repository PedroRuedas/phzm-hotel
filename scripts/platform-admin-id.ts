import 'dotenv/config';

import pg from 'pg';

import { findUserIdByEmail } from '../src/modules/billing/platform-admin-id';

/**
 * Uso: `pnpm admin:id <email>` (lê DATABASE_URL_OWNER do .env). Imprime o id de usuário da conta
 * com esse e-mail, para colar em `PLATFORM_ADMIN_USER_IDS`. Sem conta, sai com erro: crie a conta
 * primeiro em /cadastro. Só linha de comando; o web nunca chama.
 */
async function main(): Promise<void> {
  const [email] = process.argv.slice(2);
  if (!email) throw new Error('Uso: pnpm admin:id <email>');
  const ownerUrl = process.env.DATABASE_URL_OWNER;
  if (!ownerUrl) throw new Error('DATABASE_URL_OWNER não definida.');

  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    const id = await findUserIdByEmail(client, email);
    if (!id)
      throw new Error(`Nenhuma conta com o e-mail ${email}. Crie a conta em /cadastro antes.`);
    console.log(id);
  } finally {
    await client.end();
  }
}

main()
  .then(() => process.exit(0))
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
