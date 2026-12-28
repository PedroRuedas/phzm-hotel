'use server';

import { APIError } from 'better-auth/api';
import { redirect } from 'next/navigation';
import { z } from 'zod';

import { enforcePasswordResetSubmitLimit } from '@/server/auth/attempt-limits';
import { MIN_PASSWORD_LENGTH, getAuth } from '@/server/auth/auth';
import { RateLimitedError } from '@/server/security/rate-limit';

export interface ResetPasswordState {
  /** Erro do formulário (link inválido, limite, falha). */
  error?: string;
  /** Erro do campo da senha nova. */
  fieldError?: string;
}

const MAX_PASSWORD_LENGTH = 128;
const INVALID_LINK = 'Este link não vale mais. Peça outro.';

const schema = z.object({
  token: z.string().min(1).max(256),
  password: z.string().min(MIN_PASSWORD_LENGTH).max(MAX_PASSWORD_LENGTH),
});

function text(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === 'string' ? value : '';
}

export async function resetPasswordAction(
  _prev: ResetPasswordState,
  formData: FormData,
): Promise<ResetPasswordState> {
  const parsed = schema.safeParse({
    token: text(formData, 'token'),
    password: text(formData, 'password'),
  });
  if (!parsed.success) {
    const tokenIssue = parsed.error.issues.some((issue) => issue.path[0] === 'token');
    if (tokenIssue) return { error: INVALID_LINK };
    return {
      fieldError: `A senha precisa ter de ${MIN_PASSWORD_LENGTH} a ${MAX_PASSWORD_LENGTH} caracteres.`,
    };
  }

  try {
    await enforcePasswordResetSubmitLimit();
    // O Better Auth consome o token na mesma transação da troca e derruba as outras sessões
    // (`revokeSessionsOnPasswordReset`); a auditoria sai em `onPasswordReset`.
    await getAuth().api.resetPassword({
      body: { token: parsed.data.token, newPassword: parsed.data.password },
    });
  } catch (error) {
    if (error instanceof RateLimitedError) return { error: error.message };
    if (error instanceof APIError && error.status === 'BAD_REQUEST') return { error: INVALID_LINK };
    console.error(
      JSON.stringify({
        event: 'auth.password_reset_failed',
        error: error instanceof Error ? error.name : 'unknown',
      }),
    );
    return { error: 'Não foi possível trocar a senha agora. Tente de novo.' };
  }

  redirect('/entrar?senha=redefinida');
}
