'use server';

import { APIError } from 'better-auth/api';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { z } from 'zod';

import { getInvitationPreview } from '@/modules/invitations/invitation-preview';
import {
  InvitationExpiredError,
  InvitationNotPendingError,
  acceptInvitation,
} from '@/modules/invitations/invitations';
import { enforceSignUpLimit } from '@/server/auth/attempt-limits';
import { getAuth } from '@/server/auth/auth';
import { ForbiddenError, NotFoundError, UnauthorizedError } from '@/server/auth/errors';
import {
  InvalidCredentialsError,
  signInFromAction,
  signOutFromAction,
} from '@/server/auth/sign-in';
import { RateLimitedError } from '@/server/security/rate-limit';

export interface AcceptState {
  fieldErrors: { name?: string; password?: string };
  formError?: string;
}

const signupInput = z.object({
  name: z.string().trim().min(2).max(80),
  password: z.string().min(10).max(128),
});

function text(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === 'string' ? value : '';
}

/**
 * Aceita o convite em um passo: `mode` = accept (já logado), signin (conta existe)
 * ou signup (conta nova). O e-mail vem SEMPRE do convite no banco, nunca do form.
 */
export async function acceptInviteAction(
  invitationId: string,
  _prev: AcceptState,
  formData: FormData,
): Promise<AcceptState> {
  const preview = await getInvitationPreview(invitationId);
  if (!preview || preview.state !== 'pending') {
    return { fieldErrors: {}, formError: 'Este convite não está mais disponível.' };
  }

  const mode = text(formData, 'mode');
  let sessionHeaders: Headers;
  try {
    if (mode === 'signup') {
      const parsed = signupInput.safeParse({
        name: text(formData, 'name'),
        password: text(formData, 'password'),
      });
      if (!parsed.success) {
        const fieldErrors: AcceptState['fieldErrors'] = {};
        for (const issue of parsed.error.issues) {
          if (issue.path[0] === 'name') fieldErrors.name = 'Informe seu nome (de 2 a 80 letras).';
          if (issue.path[0] === 'password') {
            fieldErrors.password = 'A senha precisa ter de 10 a 128 caracteres.';
          }
        }
        return { fieldErrors };
      }
      await enforceSignUpLimit();
      await getAuth().api.signUpEmail({
        body: { name: parsed.data.name, email: preview.email, password: parsed.data.password },
      });
      sessionHeaders = await signInFromAction(preview.email, parsed.data.password);
    } else if (mode === 'signin') {
      sessionHeaders = await signInFromAction(preview.email, text(formData, 'password'));
    } else {
      sessionHeaders = await headers();
    }
  } catch (error) {
    if (error instanceof RateLimitedError) {
      return { fieldErrors: {}, formError: error.message };
    }
    if (error instanceof InvalidCredentialsError) {
      return { fieldErrors: { password: 'Senha incorreta.' } };
    }
    if (error instanceof APIError) {
      return {
        fieldErrors: {},
        formError: 'Já existe uma conta com este e-mail. Recarregue a página e entre com ela.',
      };
    }
    throw error;
  }

  let tenantSlug: string;
  try {
    ({ tenantSlug } = await acceptInvitation(sessionHeaders, invitationId));
  } catch (error) {
    if (error instanceof InvitationExpiredError || error instanceof InvitationNotPendingError) {
      return { fieldErrors: {}, formError: error.message };
    }
    if (error instanceof ForbiddenError) {
      return { fieldErrors: {}, formError: 'Este convite é para outro e-mail.' };
    }
    if (error instanceof UnauthorizedError || error instanceof NotFoundError) {
      return {
        fieldErrors: {},
        formError: 'Não foi possível aceitar o convite. Entre e tente de novo.',
      };
    }
    throw error;
  }
  redirect(`/painel/${tenantSlug}`);
}

export async function signOutToInviteAction(invitationId: string): Promise<void> {
  await signOutFromAction();
  redirect(`/convite/${invitationId}`);
}
