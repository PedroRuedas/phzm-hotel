import 'dotenv/config';

import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

// O diff de uma pasta de migrations precisa de um banco vazio e descartável (shadow).
if (!process.env.SHADOW_DATABASE_URL) {
  console.error(
    'SHADOW_DATABASE_URL não definida. `pnpm db:drift` precisa de um banco vazio e descartável ' +
      '(ex.: postgresql://postgres:postgres@localhost:54320/phzm_shadow). Veja o .env.example.',
  );
  process.exit(1);
}

const prismaCli = createRequire(import.meta.url).resolve('prisma/build/index.js');
const result = spawnSync(
  process.execPath,
  [
    prismaCli,
    'migrate',
    'diff',
    '--from-migrations',
    'prisma/migrations',
    '--to-schema',
    'prisma/schema.prisma',
    '--exit-code',
  ],
  { stdio: 'inherit' },
);
process.exit(result.status ?? 1);
