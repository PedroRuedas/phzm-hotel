import { startEmbedded } from './embedded-pg';

const DEV_PORT = 54320;

async function main(): Promise<void> {
  const server = await startEmbedded({ dir: '.pg-data/dev', port: DEV_PORT });
  console.log(
    `Postgres de desenvolvimento no ar: postgres://postgres:postgres@localhost:${DEV_PORT}/postgres`,
  );
  console.log('Ctrl+C para parar.');

  let stopping = false;
  const shutdown = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    console.log('\nParando o Postgres...');
    await server.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
