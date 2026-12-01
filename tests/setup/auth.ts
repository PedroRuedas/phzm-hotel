import { getAuth } from '@/server/auth/auth';

/** Faz login real e devolve os Headers com o cookie de sessão, como um request do navegador. */
export async function signInHeaders(email: string, password: string): Promise<Headers> {
  const response = await getAuth().api.signInEmail({
    body: { email, password },
    asResponse: true,
  });
  const cookie = response.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
  if (!cookie) throw new Error('signInHeaders: login sem cookie de sessão');
  return new Headers({ cookie });
}
