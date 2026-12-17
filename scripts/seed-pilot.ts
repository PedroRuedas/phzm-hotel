import 'dotenv/config';

import pg from 'pg';

import { getEnv } from '../src/env';
import { resolvePilotPassword } from '../src/modules/demo/pilot-password';
import { PILOT, seedPilot } from '../src/modules/demo/seed-pilot';

/**
 * Uso: `pnpm db:seed:pilot` (lê o .env). Cria o hotel piloto "Hotel Líder" (slug `hotel-lider`,
 * dono `lider@phzm.local`) com 48 apartamentos, ocupações de exemplo, hospedagens encerradas
 * com consumos e pagamentos (para os Indicadores), quartos sujos e a marca `hotel-lider`.
 * Rodar de novo não duplica nada; se o slug já for de outro dono, recusa sem mexer na marca.
 * Senha: SEED_PILOT_PASSWORD. O padrão `lider-phzm-2026` só vale com banco local (localhost,
 * 127.0.0.1 ou ::1). Com NODE_ENV=production, exige `--force` e a senha do ambiente.
 */
async function main(): Promise<void> {
  const ownerUrl = process.env.DATABASE_URL_OWNER;
  const envPassword = process.env.SEED_PILOT_PASSWORD;
  // DATABASE_URL (onde o seed cria o hotel) e DATABASE_URL_OWNER (onde grava a marca).
  const password = resolvePilotPassword({
    nodeEnv: process.env.NODE_ENV,
    force: process.argv.includes('--force'),
    envPassword,
    databaseUrls: [process.env.DATABASE_URL, ownerUrl],
  });
  const fromEnv = Boolean(envPassword?.trim());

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
    console.log(`Vitrine:   ${getEnv().APP_URL}/reservar/${result.slug}`);
    console.log(`Entrar em: ${getEnv().APP_URL}/entrar/${result.slug}`);
    console.log(`Painel:    ${getEnv().APP_URL}/${result.slug}`);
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
