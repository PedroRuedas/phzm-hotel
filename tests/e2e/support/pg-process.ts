/**
 * Processo filho que mantém o Postgres embutido do E2E. Fica fora do processo do
 * Playwright porque o embedded-postgres registra um exit-hook assíncrono que o
 * `process.exit` do Playwright não consegue rodar (e avisa no stderr).
 * Para quando o pai pede ('stop') ou some (canal IPC fechado).
 */
import { startEmbedded } from '../../../scripts/embedded-pg';

import { E2E_PG_PORT } from './db-urls';

async function main(): Promise<void> {
  const server = await startEmbedded({ dir: '.pg-data/e2e', port: E2E_PG_PORT });
  let stopping = false;
  const stop = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    await server.stop();
    if (process.connected) process.disconnect();
  };
  process.on('message', (message) => {
    if (message === 'stop') void stop();
  });
  process.on('disconnect', () => void stop());
  process.send?.('ready');
}

main().catch((error: unknown) => {
  process.send?.({ error: error instanceof Error ? error.message : String(error) });
  process.exitCode = 1;
  if (process.connected) process.disconnect();
});
