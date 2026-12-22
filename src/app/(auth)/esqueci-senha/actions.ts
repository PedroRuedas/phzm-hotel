'use server';

import { z } from 'zod';

import { enforcePasswordResetLimit } from '@/server/auth/attempt-limits';
import { getAuth } from '@/server/auth/auth';
import { RateLimitedError } from '@/server/security/rate-limit';

export interface ForgotPasswordState {
  done?: true;
  message?: string;
  error?: string;
}

/** A mesma resposta com ou sem conta: a tela não revela quem tem cadastro. */
const DONE_MESSAGE = 'Se houver conta com esse e-mail, enviamos um link.';

const schema = z.object({ email: z.email() });

export async function requestPasswordResetAction(
  _prev: ForgotPasswordState,
  formData: FormData,
): Promise<ForgotPasswordState> {
  const raw = formData.get('email');
  const parsed = schema.safeParse({
    email: typeof raw === 'string' ? raw.trim().toLowerCase() : '',
  });
  if (!parsed.success) return { error: 'Informe um e-mail válido.' };
  const { email } = parsed.data;

  try {
    // Antes do Better Auth: auth.api no servidor não passa pelo rate limiter HTTP dele.
    await enforcePasswordResetLimit(email);
    // Sem `headers`: chamada de servidor, sem request do navegador. O link do e-mail sai do
    // token em `sendResetPassword` (src/server/auth/auth.ts), não deste `redirectTo`.
    await getAuth().api.requestPasswordReset({ body: { email, redirectTo: '/redefinir-senha' } });
  } catch (error) {
    if (error instanceof RateLimitedError) return { error: error.message };
    // Falha de envio ou do banco: só o nome do erro no log (nada do e-mail). A resposta é a
    // mesma, senão um erro só para contas existentes revelaria o cadastro.
    console.error(
      JSON.stringify({
        event: 'auth.password_reset_request_failed',
        error: error instanceof Error ? error.name : 'unknown',
      }),
    );
  }
  return { done: true, message: DONE_MESSAGE };
}
