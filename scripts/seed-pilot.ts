import 'dotenv/config';

import pg from 'pg';

import { getEnv } from '../src/env';
import { PILOT, seedPilot } from '../src/modules/demo/seed-pilot';

const DEV_PASSWORD = 'lider-phzm-2026';

/**
 * Uso: `pnpm db:seed:pilot` (lê o .env). Cria o hotel piloto "Hotel Líder" (slug `hotel-lider`,
 * dono `lider@phzm.local`) com os quartos e reservas de exemplo do demo e a marca `hotel-lider`.
 * Rodar de novo não duplica nada. Senha: SEED_PILOT_PASSWORD; fora de produção, o padrão é
 * `lider-phzm-2026`. Recusa rodar com NODE_ENV=production, a não ser com `--force` (e aí a
 * senha precisa vir do ambiente).
 */
async function main(): Promise<void> {
  const production = process.env.NODE_ENV === 'production';
  if (production && !process.argv.includes('--force')) {
    throw new Error('Recusado: NODE_ENV=production. Use --force se for mesmo o que você quer.');
  }
  const fromEnv = process.env.SEED_PILOT_PASSWORD?.trim();
  if (production && !fromEnv) throw new Error('Em produção, defina SEED_PILOT_PASSWORD.');
  const password = fromEnv || DEV_PASSWORD;

  const ownerUrl = process.env.DATABASE_URL_OWNER;
  if (!ownerUrl) throw new Error('DATABASE_URL_OWNER não definida.');
  const owner = new pg.Client({ connectionString: ownerUrl });
  await owner.connect();
  try {
    const result = await seedPilot(owner, {
      ...PILOT,
      password,
      log: (message) => console.log(message),
    });
    console.log(result.brandChanged ? `Marca ${PILOT.brandKey} aplicada.` : 'Marca já aplicada.');

    console.log('');
    console.log(`Entrar em: ${getEnv().APP_URL}/entrar/${result.slug}`);
    console.log(`E-mail:    ${result.email}`);
    console.log(`Senha:     ${fromEnv ? 'o valor de SEED_PILOT_PASSWORD' : password}`);
    if (!result.created) console.log('(hotel já existia: a senha é a da primeira execução)');
  } finally {
    await owner.end();
  }
}

main()
  .then(() => process.exit(0))
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
