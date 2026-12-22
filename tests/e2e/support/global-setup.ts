import { type ChildProcess, fork, spawnSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';

import pg from 'pg';

import { ensureAppLogin } from '../../../scripts/db-setup';

import { E2E_APP_PASSWORD, E2E_DB, E2E_STORAGE_DIR, e2eAdminUrl, e2eOwnerUrl } from './db-urls';

async function recreateDatabase(adminUrl: string): Promise<void> {
  const client = new pg.Client(adminUrl);
  await client.connect();
  try {
    await client.query(`DROP DATABASE IF EXISTS ${E2E_DB} WITH (FORCE)`);
    await client.query(`CREATE DATABASE ${E2E_DB}`);
  } finally {
    await client.end();
  }
}

function migrateDeploy(ownerDbUrl: string): void {
  // O Playwright carrega este arquivo como CommonJS: sem import.meta, resolve pela raiz.
  const prismaCli = path.resolve(process.cwd(), 'node_modules/prisma/build/index.js');
  const result = spawnSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
    env: { ...process.env, DATABASE_URL_OWNER: ownerDbUrl },
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    throw new Error(`prisma migrate deploy falhou:\n${result.stdout}\n${result.stderr}`);
  }
}

/** Sobe o Postgres embutido num processo filho (ver pg-process.ts) e espera ficar pronto. */
function startEmbeddedProcess(): Promise<ChildProcess> {
  const child = fork(path.resolve(__dirname, 'pg-process.ts'), [], {
    execArgv: ['--import', 'tsx'],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  return new Promise((resolve, reject) => {
    child.once('message', (message) => {
      if (message === 'ready') resolve(child);
      else reject(new Error(`Postgres do E2E não subiu: ${JSON.stringify(message)}`));
    });
    child.once('exit', (code) => reject(new Error(`Postgres do E2E saiu com código ${code}`)));
  });
}

function stopEmbeddedProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    child.once('exit', () => resolve());
    child.send('stop');
  });
}

/**
 * Banco do E2E e diretório de documentos recriados a cada execução (slugs e e-mails fixos
 * nos testes).
 * TEST_DATABASE_URL (CI) usa o Postgres dado; senão, o embutido na porta 54330.
 * Devolve o teardown, que para o Postgres embutido.
 */
export default async function globalSetup(): Promise<() => Promise<void>> {
  // Documentos do E2E começam do zero, como o banco.
  rmSync(E2E_STORAGE_DIR, { recursive: true, force: true });
  mkdirSync(E2E_STORAGE_DIR, { recursive: true });
  const child = process.env.TEST_DATABASE_URL ? undefined : await startEmbeddedProcess();
  try {
    await recreateDatabase(e2eAdminUrl());
    await ensureAppLogin(e2eOwnerUrl(), E2E_APP_PASSWORD);
    migrateDeploy(e2eOwnerUrl());
  } catch (error) {
    if (child) await stopEmbeddedProcess(child);
    throw error;
  }
  return async () => {
    if (child) await stopEmbeddedProcess(child);
  };
}
