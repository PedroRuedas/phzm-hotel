import 'dotenv/config';

import { closeOwner } from '@/server/db/owner';

import { createBoss, registerJobs } from './boss';
import { flushWorkerSentry, initWorkerSentry, reportJobError } from './sentry';

async function main(): Promise<void> {
  initWorkerSentry();
  // O pg-boss cria e migra o schema `pgboss`, então precisa do papel owner.
  const ownerUrl = process.env.DATABASE_URL_OWNER;
  if (!ownerUrl) throw new Error('DATABASE_URL_OWNER não definida (o worker exige o papel owner).');
  // Os handlers usam o papel da aplicação (`db`, via DATABASE_URL).
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL não definida.');

  const boss = createBoss(ownerUrl);
  boss.on('error', (error) => {
    console.error(`[worker] erro do pg-boss: ${error.message}`);
    reportJobError('pg-boss', error);
  });

  await boss.start();
  await registerJobs(boss, { now: () => new Date() });
  console.log(
    '[worker] iniciado: filas system.heartbeat, reservations.expire, payments.sweep e billing.notify (a cada minuto), system.purge-rate-limit e billing.tick (de hora em hora), payments.refresh-tokens (diária), ical.sync (a cada 15 min) e billing.card-sweep (a cada 30 min) agendadas',
  );

  let stopping = false;
  const shutdown = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    console.log(`[worker] ${signal} recebido, encerrando`);
    boss
      .stop({ graceful: true, timeout: 30_000 })
      .then(() => closeOwner())
      .then(() => {
        console.log('[worker] encerrado');
        process.exit(0);
      })
      .catch((error: unknown) => {
        console.error('[worker] falha ao encerrar', error);
        process.exit(1);
      });
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch(async (error: unknown) => {
  console.error('[worker] falha ao iniciar', error);
  reportJobError('startup', error);
  await flushWorkerSentry();
  process.exit(1);
});
