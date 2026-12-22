import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

// Pre-deploy do Railway: aplica as migrations pendentes com o papel dono do schema e garante o
// login da aplicação (`phzm_web`).
// Só `migrate deploy`: nunca `migrate reset` nem `migrate dev`. Sai com código diferente de
// zero se faltar a variável ou se a migração falhar, o que cancela o deploy.
// Não imprime a URL: o prisma.config.ts lê DATABASE_URL_OWNER do ambiente.
if (!process.env.DATABASE_URL_OWNER?.trim()) {
  console.error('DATABASE_URL_OWNER não definida: o pre-deploy precisa dela para migrar o banco.');
  process.exit(1);
}

const require = createRequire(import.meta.url);

/** Roda um processo Node herdando a saída; sai do pre-deploy se ele falhar. */
function run(args, label) {
  const result = spawnSync(process.execPath, args, { stdio: 'inherit' });
  if (result.error) {
    console.error(`Não foi possível executar ${label}: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
}

run([require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], 'o prisma');

// Login `phzm_web` (sem BYPASSRLS) com a senha de APP_DB_PASSWORD: o mesmo código do
// `pnpm db:setup` (scripts/db-setup.ts), idempotente, depois das migrations, que criam o papel
// `phzm_app`. A cada deploy a senha é reaplicada, então trocá-la no Railway basta. Sem a
// variável, o login fica a cargo de quem opera o banco (`pnpm db:setup` à mão).
if (process.env.APP_DB_PASSWORD?.trim()) {
  run(['--import', 'tsx', 'scripts/db-setup-cli.ts'], 'o db:setup');
} else {
  console.warn('APP_DB_PASSWORD não definida: o login phzm_web não foi criado nem atualizado.');
}
process.exit(0);
