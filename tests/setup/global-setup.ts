import type EmbeddedPostgres from 'embedded-postgres';

import { startEmbedded } from '../../scripts/embedded-pg';

const TEST_PORT = 54329;

let server: EmbeddedPostgres | undefined;

export async function setup(): Promise<void> {
  const provided = process.env.TEST_DATABASE_URL;
  if (provided) {
    // CI: o serviço de Postgres já existe; a URL dada é a do owner.
    process.env.TEST_DATABASE_OWNER_URL = provided;
    return;
  }

  server = await startEmbedded({ dir: '.pg-data/test', port: TEST_PORT });
  process.env.TEST_DATABASE_OWNER_URL = `postgres://postgres:postgres@localhost:${TEST_PORT}/postgres`;
}

export async function teardown(): Promise<void> {
  if (server) {
    await server.stop();
    server = undefined;
  }
}
