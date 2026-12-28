import * as Sentry from '@sentry/node';

import { SENTRY_DATA_COLLECTION, scrubEvent } from '@/server/observability/scrub';
import { sentryRuntimeOptions } from '@/server/observability/sentry-env';

/** Sentry do worker. Sem `SENTRY_DSN`, não inicia e `reportJobError` não envia nada. */
export function initWorkerSentry(): void {
  const dsn = process.env.SENTRY_DSN?.trim();
  if (!dsn) return;
  Sentry.init({
    dsn,
    ...sentryRuntimeOptions(process.env),
    serverName: 'worker',
    dataCollection: SENTRY_DATA_COLLECTION,
    tracesSampleRate: 0,
    beforeSend: (event) => scrubEvent(event),
  });
}

/** Registra a falha de um job (o pg-boss ainda o marca como falho e tenta de novo). */
export function reportJobError(queue: string, error: unknown): void {
  Sentry.captureException(error, { tags: { queue } });
}

/** Envia o que estiver pendente antes de o processo sair. */
export async function flushWorkerSentry(): Promise<void> {
  await Sentry.flush(2000);
}
