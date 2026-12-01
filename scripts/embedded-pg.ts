import { existsSync, rmSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';

import EmbeddedPostgres from 'embedded-postgres';

export interface EmbeddedOptions {
  /** Diretório de dados, relativo à raiz do projeto (ex.: `.pg-data/test`). */
  dir: string;
  port: number;
  user?: string;
  password?: string;
}

function portInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

/**
 * Cria (se preciso) e sobe um Postgres embutido. Reaproveita o diretório de
 * dados existente e se recupera de um `postmaster.pid` órfão de uma execução
 * anterior que caiu.
 */
export async function startEmbedded(options: EmbeddedOptions): Promise<EmbeddedPostgres> {
  const { dir, port, user = 'postgres', password = 'postgres' } = options;
  const databaseDir = path.resolve(process.cwd(), dir);

  if (await portInUse(port)) {
    throw new Error(
      `A porta ${port} já está em uso (outro Postgres ou uma execução anterior ainda ativa). ` +
        `Encerre o processo que a usa e tente de novo.`,
    );
  }

  const pg = new EmbeddedPostgres({
    databaseDir,
    port,
    user,
    password,
    persistent: true,
    onLog: () => {},
    onError: () => {},
  });

  if (!existsSync(path.join(databaseDir, 'PG_VERSION'))) {
    await pg.initialise();
  }

  try {
    await pg.start();
  } catch (error) {
    // A porta está livre, então um postmaster.pid restante é de uma execução
    // que caiu (o pid pode até ter sido reaproveitado pelo Windows): remove e tenta uma vez.
    const pidFile = path.join(databaseDir, 'postmaster.pid');
    if (!existsSync(pidFile)) {
      throw error;
    }
    rmSync(pidFile, { force: true });
    await pg.start();
  }

  return pg;
}
