import { ROLES, type Role } from '@/server/auth/permissions';
import { db } from '@/server/db/client';

export type InvitationState = 'pending' | 'expired' | 'used';

export interface InvitationPreview {
  invitationId: string;
  email: string;
  role: Role;
  hotelName: string;
  state: InvitationState;
  /** Já existe conta com o e-mail convidado (mostra "entrar" em vez de "criar conta"). */
  hasAccount: boolean;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Dados públicos do convite para a página /convite/[id]. O id é um UUID aleatório
 * enviado só ao e-mail convidado; a página mostra apenas hotel, papel e e-mail.
 */
export async function getInvitationPreview(
  invitationId: string,
  now: Date = new Date(),
): Promise<InvitationPreview | null> {
  if (!UUID_RE.test(invitationId)) return null;
  const invitation = await db.invitation.findUnique({
    where: { id: invitationId },
    select: {
      id: true,
      email: true,
      role: true,
      status: true,
      expiresAt: true,
      organization: { select: { name: true } },
    },
  });
  if (!invitation) return null;
  const role = invitation.role;
  if (!role || !(ROLES as readonly string[]).includes(role)) return null;

  const state: InvitationState =
    invitation.status !== 'pending'
      ? 'used'
      : invitation.expiresAt.getTime() < now.getTime()
        ? 'expired'
        : 'pending';
  const account = await db.user.findUnique({
    where: { email: invitation.email.toLowerCase() },
    select: { id: true },
  });

  return {
    invitationId: invitation.id,
    email: invitation.email,
    role: role as Role,
    hotelName: invitation.organization.name,
    state,
    hasAccount: account !== null,
  };
}
