import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

import type EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';

import { ensureAppLogin } from '../../scripts/db-setup';
import { startEmbedded } from '../../scripts/embedded-pg';

const TEST_PORT = 54329;
/** Banco dedicado aos testes de integração; recriado a cada execução. */
const TEST_DB = 'phzm_test';
const APP_PASSWORD = 'phzm_web_test';

let server: EmbeddedPostgres | undefined;

function withDatabase(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

async function recreateTestDatabase(adminUrl: string): Promise<void> {
  const client = new pg.Client(adminUrl);
  await client.connect();
  try {
    await client.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
    await client.query(`CREATE DATABASE ${TEST_DB}`);
  } finally {
    await client.end();
  }
}

function migrateDeploy(ownerDbUrl: string): void {
  // Sem `shell: true` (DEP0190): chama o JS do CLI do prisma direto com o Node.
  const prismaCli = createRequire(import.meta.url).resolve('prisma/build/index.js');
  const result = spawnSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
    env: { ...process.env, DATABASE_URL_OWNER: ownerDbUrl },
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    throw new Error(`prisma migrate deploy falhou:\n${result.stdout}\n${result.stderr}`);
  }
}

export async function setup(): Promise<void> {
  const provided = process.env.TEST_DATABASE_URL;
  let adminUrl: string;

  if (provided) {
    // CI: o serviço de Postgres já existe; a URL dada é a do owner (superuser).
    adminUrl = provided;
  } else {
    server = await startEmbedded({ dir: '.pg-data/test', port: TEST_PORT });
    adminUrl = `postgres://postgres:postgres@localhost:${TEST_PORT}/postgres`;
  }

  await recreateTestDatabase(adminUrl);
  const ownerDbUrl = withDatabase(adminUrl, TEST_DB);

  await ensureAppLogin(ownerDbUrl, APP_PASSWORD);
  migrateDeploy(ownerDbUrl);

  const appParsed = new URL(ownerDbUrl);
  appParsed.username = 'phzm_web';
  appParsed.password = APP_PASSWORD;

  process.env.TEST_DATABASE_OWNER_URL = ownerDbUrl;
  process.env.TEST_DATABASE_APP_URL = appParsed.toString();
}

export async function teardown(): Promise<void> {
  if (server) {
    await server.stop();
    server = undefined;
  }
}
