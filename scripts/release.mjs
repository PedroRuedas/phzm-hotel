import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

/** Oculta o endereço do banco tanto na linha Datasource quanto nos erros do Prisma. */
export function redactMigrationOutput(output, databaseUrl) {
  let redacted = output.replace(/(Datasource[^\r\n]*? at )"[^"\r\n]+"/g, '$1"[oculto]"');
  redacted = redacted.replace(/\bpostgres(?:ql)?:\/\/[^\s"'`<>]+/gi, 'postgresql://[oculto]');
  try {
    const { hostname, port } = new URL(databaseUrl);
    if (hostname) {
      const host = hostname.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const address = new RegExp(`(?<![\\w.-])${host}:${port || '5432'}(?![\\w-]|\\.[\\w-])`, 'g');
      redacted = redacted.replace(address, '[oculto]');
      redacted = redacted.replace(new RegExp(`@${host}(?![\\w-]|\\.[\\w-])`, 'g'), '@[oculto]');
    }
  } catch {
    // Uma URL inválida também é reportada pelo Prisma.
  }
  return redacted;
}

const require = createRequire(import.meta.url);

/** Roda um processo Node e devolve seu código de saída. */
function run(args, label, databaseUrl) {
  const result = spawnSync(process.execPath, args, {
    stdio: databaseUrl ? ['inherit', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8',
  });
  if (databaseUrl) {
    process.stdout.write(redactMigrationOutput(result.stdout ?? '', databaseUrl));
    process.stderr.write(redactMigrationOutput(result.stderr ?? '', databaseUrl));
  }
  if (result.error) {
    const message = databaseUrl
      ? redactMigrationOutput(result.error.message, databaseUrl)
      : result.error.message;
    console.error(`Não foi possível executar ${label}: ${message}`);
    return 1;
  }
  return result.status ?? 1;
}

// Pre-deploy: aplica as migrations com o papel dono do schema e garante o login phzm_web.
function main() {
  const databaseUrl = process.env.DATABASE_URL_OWNER;
  if (!databaseUrl?.trim()) {
    console.error(
      'DATABASE_URL_OWNER não definida: o pre-deploy precisa dela para migrar o banco.',
    );
    return 1;
  }

  const status = run(
    [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'],
    'o prisma',
    databaseUrl,
  );
  if (status !== 0) return status;

  // Login phzm_web (sem BYPASSRLS), idempotente, com a senha de APP_DB_PASSWORD.
  if (process.env.APP_DB_PASSWORD?.trim()) {
    return run(['--import', 'tsx', 'scripts/db-setup-cli.ts'], 'o db:setup');
  }
  console.warn('APP_DB_PASSWORD não definida: o login phzm_web não foi criado nem atualizado.');
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
