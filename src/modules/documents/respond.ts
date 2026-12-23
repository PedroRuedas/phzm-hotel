/**
 * Tradução dos erros das rotas de documento em respostas HTTP (painel e pré-check-in). Nenhuma
 * recusa leva dado no corpo. Storage fora do ar vai ao Sentry como um erro novo só com o código
 * (§7.4): nunca a chave, o caminho nem a mensagem original. Limite estourado: 429 com
 * `Retry-After`.
 */
import * as Sentry from '@sentry/nextjs';

import { ForbiddenError, NotFoundError, UnauthorizedError } from '@/server/auth/errors';
import { CrossOriginError } from '@/server/http/same-origin';
import { RateLimitedError } from '@/server/security/rate-limit';
import { StorageError } from '@/server/storage/storage';

import { DOCUMENT_ERRORS, DocumentError } from './documents';

export const NO_STORE = { 'Cache-Control': 'private, no-store' } as const;

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...NO_STORE, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function reportStorageUnavailable(error: DocumentError): void {
  if (!(error.cause instanceof StorageError) || error.cause.code !== 'UNAVAILABLE') return;
  const payload = {
    event: 'documents.storage_unavailable',
    tenantId: error.tenantId,
    code: 'STORAGE_UNAVAILABLE',
  };
  console.error(JSON.stringify(payload));
  Sentry.captureException(new Error('STORAGE_UNAVAILABLE'), { extra: payload });
}

/** `{ ok: false, error }` com o status da recusa; erros desconhecidos sobem (500). */
export function documentErrorResponse(error: unknown): Response {
  if (error instanceof DocumentError) {
    if (error.code === 'STORAGE') reportStorageUnavailable(error);
    return jsonResponse({ ok: false, error: error.message }, error.status);
  }
  if (error instanceof UnauthorizedError) {
    return jsonResponse({ ok: false, error: 'Entre de novo para continuar.' }, 401);
  }
  if (error instanceof CrossOriginError || error instanceof ForbiddenError) {
    return jsonResponse({ ok: false, error: 'Sem permissão.' }, 403);
  }
  if (error instanceof RateLimitedError) {
    return new Response(JSON.stringify({ ok: false, error: error.message }), {
      status: 429,
      headers: {
        ...NO_STORE,
        'Content-Type': 'application/json; charset=utf-8',
        'Retry-After': String(error.retryAfterSeconds),
      },
    });
  }
  if (error instanceof NotFoundError) {
    return jsonResponse({ ok: false, error: DOCUMENT_ERRORS.NOT_FOUND.message }, 404);
  }
  throw error;
}
