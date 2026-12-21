import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

// Pre-deploy do Railway: aplica as migrations pendentes com o papel dono do schema.
// Só `migrate deploy`: nunca `migrate reset` nem `migrate dev`. Sai com código diferente de
// zero se faltar a variável ou se a migração falhar, o que cancela o deploy.
// Não imprime a URL: o prisma.config.ts lê DATABASE_URL_OWNER do ambiente.
if (!process.env.DATABASE_URL_OWNER?.trim()) {
  console.error('DATABASE_URL_OWNER não definida: o pre-deploy precisa dela para migrar o banco.');
  process.exit(1);
}

const prismaCli = createRequire(import.meta.url).resolve('prisma/build/index.js');
const result = spawnSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
  stdio: 'inherit',
});

if (result.error) {
  console.error(`Não foi possível executar o prisma: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
