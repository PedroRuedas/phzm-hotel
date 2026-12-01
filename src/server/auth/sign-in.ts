import { APIError } from 'better-auth/api';
import { headers } from 'next/headers';

import { enforceSignInLimit } from './attempt-limits';
import { getAuth } from './auth';

export class InvalidCredentialsError extends Error {
  constructor() {
    super('E-mail ou senha incorretos.');
    this.name = 'InvalidCredentialsError';
  }
}

/**
 * Login dentro de uma Server Action, com limite de tentativas. O plugin nextCookies grava o cookie na resposta;
 * o retorno são Headers com esse cookie, para chamar funções que exigem sessão
 * (ex.: acceptInvitation) ainda no mesmo request, antes do navegador recebê-lo.
 */
export async function signInFromAction(email: string, password: string): Promise<Headers> {
  // Antes do Better Auth: auth.api no servidor não passa pelo rate limiter HTTP dele.
  // Lança RateLimitedError (sem chamar o Better Auth) quando estoura.
  await enforceSignInLimit(email);
  try {
    const { headers: responseHeaders } = await getAuth().api.signInEmail({
      body: { email, password },
      headers: await headers(),
      returnHeaders: true,
    });
    const cookie = responseHeaders
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ');
    return new Headers({ cookie });
  } catch (error) {
    if (
      error instanceof APIError &&
      (error.status === 'UNAUTHORIZED' || error.status === 'BAD_REQUEST')
    ) {
      throw new InvalidCredentialsError();
    }
    throw error;
  }
}

export async function signOutFromAction(): Promise<void> {
  await getAuth().api.signOut({ headers: await headers() });
}
