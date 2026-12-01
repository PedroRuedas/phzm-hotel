import { forbidden, notFound, redirect } from 'next/navigation';

import { ForbiddenError, NotFoundError, UnauthorizedError } from './errors';

/** Aceita só caminhos internos (`/x`), nunca `//host` nem URLs absolutas. */
export function safeNextPath(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (!value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) return null;
  return value;
}

/**
 * Traduz os erros de autorização para a resposta da página:
 * sem sessão → /entrar (voltando para `nextPath`), hotel inexistente → 404, sem vínculo/papel → 403.
 */
export async function guardPage<T>(nextPath: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof UnauthorizedError) {
      redirect(`/entrar?next=${encodeURIComponent(nextPath)}`);
    }
    if (error instanceof NotFoundError) notFound();
    if (error instanceof ForbiddenError) forbidden();
    throw error;
  }
}
