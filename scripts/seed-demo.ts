import 'dotenv/config';

import { getEnv } from '../src/env';
import { DEMO_EMAIL, seedDemo } from '../src/modules/demo/seed-demo';

/**
 * Uso: `pnpm db:seed` (lê o .env). Cria o hotel "Pousada Demo" (slug `pousada-demo`) com quartos,
 * tarifas e reservas relativas a hoje. Rodar de novo não duplica nada.
 * Recusa rodar com NODE_ENV=production, a não ser com `--force`.
 */
async function main(): Promise<void> {
  if (process.env.NODE_ENV === 'production' && !process.argv.includes('--force')) {
    throw new Error('Recusado: NODE_ENV=production. Use --force se for mesmo o que você quer.');
  }
  const password = process.env.SEED_DEMO_PASSWORD?.trim();
  if (!password) throw new Error('SEED_DEMO_PASSWORD não definida (veja o .env.example).');

  const result = await seedDemo({ password, log: (message) => console.log(message) });

  console.log('');
  console.log(`Entrar em: ${getEnv().APP_URL}/entrar`);
  console.log(`Painel:    ${getEnv().APP_URL}/painel/${result.slug}`);
  console.log(`E-mail:    ${DEMO_EMAIL}`);
  console.log('Senha:     o valor de SEED_DEMO_PASSWORD no .env');
  if (!result.created) console.log('(hotel já existia: a senha é a da primeira execução)');
}

main()
  .then(() => process.exit(0))
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
