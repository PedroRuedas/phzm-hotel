import 'dotenv/config';

import pg from 'pg';

import { setTenantBrand } from '../src/modules/tenants/brand';

/**
 * Uso: `pnpm brand:set <slugDoHotel> <chave|padrao>` (lê DATABASE_URL_OWNER do .env).
 * `padrao` remove a marca e volta ao tema do Phzm. Único escritor de `tenant.brand_key`.
 */
async function main(): Promise<void> {
  const [tenantSlug, rawKey] = process.argv.slice(2);
  if (!tenantSlug || !rawKey) throw new Error('Uso: pnpm brand:set <slugDoHotel> <chave|padrao>');
  const ownerUrl = process.env.DATABASE_URL_OWNER;
  if (!ownerUrl) throw new Error('DATABASE_URL_OWNER não definida.');

  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    const brandKey = rawKey === 'padrao' ? null : rawKey;
    const { previous, current } = await setTenantBrand(client, { tenantSlug, brandKey });
    console.log(`Hotel ${tenantSlug}: marca ${previous ?? 'padrão'} → ${current ?? 'padrão'}.`);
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
