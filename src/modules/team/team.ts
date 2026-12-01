import { ROLES, type Role } from '@/server/auth/permissions';
import { db } from '@/server/db/client';

export interface TeamMember {
  memberId: string;
  userId: string;
  name: string;
  email: string;
  role: Role;
}

export interface PendingInvitation {
  invitationId: string;
  email: string;
  role: Role;
  expiresAt: Date;
}

function asRole(value: string | null): Role | null {
  return value && (ROLES as readonly string[]).includes(value) ? (value as Role) : null;
}

/**
 * Equipe do hotel. Lê as tabelas do Better Auth (sem RLS), então o filtro por
 * organização é obrigatório: `tenantId` vem SEMPRE de requireMembership.
 */
export async function listTeam(
  tenantId: string,
  now: Date = new Date(),
): Promise<{ members: TeamMember[]; invitations: PendingInvitation[] }> {
  const [members, invitations] = await Promise.all([
    db.member.findMany({
      where: { organizationId: tenantId },
      select: { id: true, userId: true, role: true, user: { select: { name: true, email: true } } },
      orderBy: { createdAt: 'asc' },
    }),
    db.invitation.findMany({
      where: { organizationId: tenantId, status: 'pending', expiresAt: { gt: now } },
      select: { id: true, email: true, role: true, expiresAt: true },
      orderBy: { createdAt: 'desc' },
    }),
  ]);

  return {
    members: members.flatMap((m) => {
      const role = asRole(m.role);
      return role
        ? [{ memberId: m.id, userId: m.userId, name: m.user.name, email: m.user.email, role }]
        : [];
    }),
    invitations: invitations.flatMap((i) => {
      const role = asRole(i.role);
      return role ? [{ invitationId: i.id, email: i.email, role, expiresAt: i.expiresAt }] : [];
    }),
  };
}
