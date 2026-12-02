import { z } from 'zod';

import { recordAudit } from '@/modules/audit/audit';
import { getAuth } from '@/server/auth/auth';
import { ForbiddenError, NotFoundError } from '@/server/auth/errors';
import { ROLES, type Role, can } from '@/server/auth/permissions';
import { requireMembership, requireSession } from '@/server/auth/session';
import { db } from '@/server/db/client';
import { withTenant } from '@/server/db/tenant';

export class InvitationExpiredError extends Error {
  readonly code = 'INVITATION_EXPIRED' as const;
  constructor(message = 'Este convite expirou. Peça um novo ao hotel.') {
    super(message);
    this.name = 'InvitationExpiredError';
  }
}

export class InvitationNotPendingError extends Error {
  readonly code = 'INVITATION_NOT_PENDING' as const;
  constructor(message = 'Este convite já foi usado ou cancelado.') {
    super(message);
    this.name = 'InvitationNotPendingError';
  }
}

const inviteSchema = z.object({
  email: z.email().transform((value) => value.toLowerCase()),
  role: z.enum(ROLES),
});

export async function inviteMember(
  headers: Headers,
  tenantSlug: string,
  rawInput: { email: string; role: Role },
): Promise<{ invitationId: string }> {
  // Nossa autorização vem primeiro; o Better Auth é só a segunda barreira.
  const { userId, tenantId, role } = await requireMembership(headers, tenantSlug, 'members.manage');
  const input = inviteSchema.parse(rawInput);
  if (input.role === 'owner' && !can(role, 'members.manage_owner')) throw new ForbiddenError();

  // O Better Auth cancela o convite pendente ao reconvidar (cancelPendingInvitationsOnReInvite);
  // buscamos antes para auditar o cancelamento, já que a biblioteca não nos devolve quais foram.
  const replaced = await db.invitation.findMany({
    where: { organizationId: tenantId, email: input.email, status: 'pending' },
    select: { id: true },
  });

  const invitation = await getAuth().api.createInvitation({
    headers,
    body: { email: input.email, role: input.role, organizationId: tenantId },
  });

  await withTenant(tenantId, async (tx) => {
    for (const old of replaced) {
      await recordAudit(tx, {
        actorUserId: userId,
        action: 'member.invitation_canceled',
        entity: 'invitation',
        entityId: old.id,
        metadata: { email: input.email, replacedBy: invitation.id },
      });
    }
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'member.invited',
      entity: 'invitation',
      entityId: invitation.id,
      metadata: { email: input.email, role: input.role },
    });
  });
  return { invitationId: invitation.id };
}

export async function acceptInvitation(
  headers: Headers,
  invitationId: string,
): Promise<{ tenantSlug: string }> {
  const { userId, email } = await requireSession(headers);

  const invitation = await db.invitation.findUnique({
    where: { id: invitationId },
    select: { email: true, status: true, expiresAt: true, organizationId: true },
  });
  if (!invitation) throw new NotFoundError();
  // O convite pertence ao e-mail convidado: outra conta nunca o consome.
  if (email.toLowerCase() !== invitation.email.toLowerCase()) throw new ForbiddenError();
  if (invitation.status !== 'pending') throw new InvitationNotPendingError();
  if (invitation.expiresAt.getTime() < Date.now()) throw new InvitationExpiredError();

  const { member } = await getAuth().api.acceptInvitation({ headers, body: { invitationId } });
  await withTenant(invitation.organizationId, (tx) =>
    recordAudit(tx, {
      actorUserId: userId,
      action: 'member.joined',
      entity: 'member',
      entityId: member.id,
      metadata: { role: member.role },
    }),
  );

  const org = await db.organization.findUnique({
    where: { id: invitation.organizationId },
    select: { slug: true },
  });
  if (!org) throw new NotFoundError();
  return { tenantSlug: org.slug };
}
