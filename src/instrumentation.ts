import * as Sentry from '@sentry/nextjs';

import { SENTRY_DATA_COLLECTION, scrubEvent } from '@/server/observability/scrub';

/**
 * Sentry só no servidor Node do Next (o navegador não carrega o SDK). Sem `SENTRY_DSN`, nada é
 * iniciado e o `onRequestError` não envia nada. Lido direto do ambiente, não do `env.ts`: o
 * monitor de erros sobe mesmo se outra variável estiver errada.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const dsn = process.env.SENTRY_DSN?.trim();
  if (!dsn) return;

  Sentry.init({
    dsn,
    environment: process.env.RAILWAY_ENVIRONMENT_NAME ?? process.env.NODE_ENV,
    release: process.env.RAILWAY_GIT_COMMIT_SHA,
    dataCollection: SENTRY_DATA_COLLECTION,
    tracesSampleRate: 0,
    beforeSend: (event) => scrubEvent(event),
  });
}

export const onRequestError = Sentry.captureRequestError;
