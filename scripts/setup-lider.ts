import 'dotenv/config';

import pg from 'pg';

import { setupLiderProduction } from '../src/modules/demo/setup-lider-production';

/**
 * Uso: `pnpm lider:setup [slug]` (padrão `hotel-lider`). Num hotel já cadastrado em /cadastro,
 * aplica a marca do Hotel Líder, cria as categorias e os 48 apartamentos da planta com a tarifa
 * padrão e ativa a assinatura do piloto. Não cria nada de exemplo. Pode rodar de novo.
 * Precisa de DATABASE_URL (phzm_web) e DATABASE_URL_OWNER.
 */
async function main(): Promise<void> {
  const slug = process.argv[2] ?? 'hotel-lider';
  const ownerUrl = process.env.DATABASE_URL_OWNER;
  if (!ownerUrl) throw new Error('DATABASE_URL_OWNER não definida.');
  const owner = new pg.Client({ connectionString: ownerUrl });
  await owner.connect();
  try {
    const result = await setupLiderProduction(owner, { slug });
    console.log(`Hotel ${slug}: ${result.roomsCreated} apartamentos criados agora.`);
    console.log(result.brandChanged ? 'Marca do Hotel Líder aplicada.' : 'Marca já aplicada.');
    console.log('Assinatura do piloto ativa. Nenhum dado de exemplo foi criado.');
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
