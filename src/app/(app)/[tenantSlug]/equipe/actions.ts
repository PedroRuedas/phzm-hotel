'use server';

import { APIError } from 'better-auth/api';
import { headers } from 'next/headers';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';

import { inviteMember } from '@/modules/invitations/invitations';
import { ForbiddenError, NotFoundError, UnauthorizedError } from '@/server/auth/errors';
import { ROLES } from '@/server/auth/permissions';

export interface InviteState {
  /** Muda a cada envio com sucesso (o form usa para limpar os campos e avisar). */
  sentTo?: string;
  sentAt?: number;
  fieldErrors: { email?: string; role?: string };
  formError?: string;
}

const inviteInput = z.object({
  email: z.email(),
  role: z.enum(ROLES),
});

export async function inviteAction(
  tenantSlug: string,
  _prev: InviteState,
  formData: FormData,
): Promise<InviteState> {
  const parsed = inviteInput.safeParse({
    email: String(formData.get('email') ?? '').trim(),
    role: formData.get('role'),
  });
  if (!parsed.success) {
    const fieldErrors: InviteState['fieldErrors'] = {};
    for (const issue of parsed.error.issues) {
      if (issue.path[0] === 'email') fieldErrors.email = 'Informe um e-mail válido.';
      if (issue.path[0] === 'role') fieldErrors.role = 'Escolha um papel.';
    }
    return { fieldErrors };
  }

  try {
    await inviteMember(await headers(), tenantSlug, parsed.data);
  } catch (error) {
    if (
      error instanceof ForbiddenError ||
      error instanceof NotFoundError ||
      error instanceof UnauthorizedError
    ) {
      return { fieldErrors: {}, formError: 'Você não tem permissão para convidar com esse papel.' };
    }
    if (error instanceof APIError && error.status === 'BAD_REQUEST') {
      return {
        fieldErrors: { email: 'Este e-mail já está na equipe ou já tem um convite pendente.' },
      };
    }
    console.error('inviteAction: falha ao convidar', error);
    return {
      fieldErrors: {},
      formError: 'Não foi possível enviar o convite agora. Tente de novo.',
    };
  }

  revalidatePath(`/${tenantSlug}/equipe`);
  return { fieldErrors: {}, sentTo: parsed.data.email.toLowerCase(), sentAt: Date.now() };
}
