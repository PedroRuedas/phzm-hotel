import { PgBoss } from 'pg-boss';

import { runCardSweep } from './jobs/billing-card-sweep';
import { runBillingNotify } from './jobs/billing-notify';
import { runBillingTick } from './jobs/billing-tick';
import { runExpireReservations } from './jobs/expire-reservations';
import { runHeartbeat } from './jobs/heartbeat';
import { runIcalSync } from './jobs/ical-sync';
import { runPaymentsSweep } from './jobs/payments-sweep';
import { runPurgeRateLimit } from './jobs/purge-rate-limit';
import { runRefreshMpTokens } from './jobs/refresh-mp-tokens';
import { reportJobError } from './sentry';

/** Filas do worker. As próximas fases adicionam as suas aqui. */
export const QUEUES = {
  heartbeat: 'system.heartbeat',
  purgeRateLimit: 'system.purge-rate-limit',
  expireReservations: 'reservations.expire',
  refreshMpTokens: 'payments.refresh-tokens',
  paymentsSweep: 'payments.sweep',
  icalSync: 'ical.sync',
  billingTick: 'billing.tick',
  billingNotify: 'billing.notify',
  billingCardSweep: 'billing.card-sweep',
} as const;

/** Dependências injetadas nos handlers (relógio, e nas próximas fases, clientes externos). */
export type JobDeps = { now: () => Date };

export type RegisterOptions = {
  /** Intervalo de polling dos workers, em segundos (mínimo 0.5). Padrão do pg-boss: 2. */
  pollingIntervalSeconds?: number;
};

/**
 * Cria o pg-boss no schema `pgboss`. Precisa da conexão owner: o pg-boss cria e
 * migra o próprio schema.
 */
export function createBoss(connectionString: string): PgBoss {
  return new PgBoss({ connectionString, schema: 'pgboss' });
}

/** Cria as filas, registra os workers e agenda os crons. Idempotente. */
export async function registerJobs(
  boss: PgBoss,
  deps: JobDeps,
  options: RegisterOptions = {},
): Promise<void> {
  // pg-boss 10+: a fila precisa existir antes de send/work/schedule.
  await boss.createQueue(QUEUES.heartbeat);
  // O pg-boss rejeita `pollingIntervalSeconds: undefined`; só passa se definido.
  const workOptions =
    options.pollingIntervalSeconds === undefined
      ? {}
      : { pollingIntervalSeconds: options.pollingIntervalSeconds };
  // Cada job que falha vai para o Sentry e continua falhando para o pg-boss (que tenta de novo).
  const work = (queue: string, run: () => Promise<unknown>) =>
    boss.work(queue, workOptions, async () => {
      try {
        await run();
      } catch (error) {
        reportJobError(queue, error);
        throw error;
      }
    });
  await work(QUEUES.heartbeat, () => runHeartbeat(deps));
  await boss.schedule(QUEUES.heartbeat, '* * * * *');

  await boss.createQueue(QUEUES.purgeRateLimit);
  await work(QUEUES.purgeRateLimit, () => runPurgeRateLimit(deps));
  await boss.schedule(QUEUES.purgeRateLimit, '0 * * * *');

  await boss.createQueue(QUEUES.expireReservations);
  await work(QUEUES.expireReservations, () => runExpireReservations(deps));
  await boss.schedule(QUEUES.expireReservations, '* * * * *');

  await boss.createQueue(QUEUES.refreshMpTokens);
  await work(QUEUES.refreshMpTokens, () => runRefreshMpTokens(deps));
  await boss.schedule(QUEUES.refreshMpTokens, '0 4 * * *');

  await boss.createQueue(QUEUES.paymentsSweep);
  await work(QUEUES.paymentsSweep, () => runPaymentsSweep(deps));
  await boss.schedule(QUEUES.paymentsSweep, '* * * * *');

  await boss.createQueue(QUEUES.icalSync);
  await work(QUEUES.icalSync, () => runIcalSync(deps));
  await boss.schedule(QUEUES.icalSync, '*/15 * * * *');

  // Assinatura: status do dia (no fuso de cada hotel) e cobranças vencidas.
  await boss.createQueue(QUEUES.billingTick);
  await work(QUEUES.billingTick, () => runBillingTick(deps));
  await boss.schedule(QUEUES.billingTick, '15 * * * *');

  // E-mails de cobrança da outbox (`billing_notification`), um minuto depois do evento no máximo.
  await boss.createQueue(QUEUES.billingNotify);
  await work(QUEUES.billingNotify, () => runBillingNotify(deps));
  await boss.schedule(QUEUES.billingNotify, '* * * * *');

  // Cartão recorrente: webhook perdido é renovação perdida. Roda com ou sem a flag do cartão.
  await boss.createQueue(QUEUES.billingCardSweep);
  await work(QUEUES.billingCardSweep, () => runCardSweep(deps));
  await boss.schedule(QUEUES.billingCardSweep, '*/30 * * * *');
}
