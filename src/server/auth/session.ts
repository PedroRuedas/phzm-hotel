import { db } from '@/server/db/client';

import { getAuth } from './auth';
import { ForbiddenError, NotFoundError, UnauthorizedError } from './errors';
import { type Action, ROLES, type Role, can } from './permissions';

const SLUG_FORMAT = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_SLUG_LENGTH = 48;

function parseRole(value: string): Role | null {
  return (ROLES as readonly string[]).includes(value) ? (value as Role) : null;
}

export async function requireSession(headers: Headers): Promise<{ userId: string; email: string }> {
  const session = await getAuth().api.getSession({ headers });
  if (!session) throw new UnauthorizedError();
  return { userId: session.user.id, email: session.user.email };
}

/**
 * Porta de autorização de toda página/ação do hotel: sessão válida, hotel existente,
 * vínculo do usuário com ele e (opcional) permissão para a ação. Falha fechada.
 */
export async function requireMembership(
  headers: Headers,
  tenantSlug: string,
  action?: Action,
): Promise<{ userId: string; tenantId: string; role: Role }> {
  const { userId } = await requireSession(headers);

  if (tenantSlug.length > MAX_SLUG_LENGTH || !SLUG_FORMAT.test(tenantSlug)) {
    throw new NotFoundError();
  }
  // tenant tem RLS; a função SECURITY DEFINER resolve o slug sem contexto de tenant.
  const rows = await db.$queryRaw<
    { id: string | null }[]
  >`select public.tenant_id_by_slug(${tenantSlug}) as id`;
  const tenantId = rows[0]?.id;
  if (!tenantId) throw new NotFoundError();

  const member = await db.member.findFirst({
    where: { organizationId: tenantId, userId },
    select: { role: true },
  });
  if (!member) throw new ForbiddenError();

  const role = parseRole(member.role);
  if (!role) throw new ForbiddenError();
  if (action && !can(role, action)) throw new ForbiddenError();

  return { userId, tenantId, role };
}

/** Hotéis do usuário (seletor). Nome e slug vêm de organization, iguais aos do tenant na criação. */
export async function listMyTenants(
  userId: string,
): Promise<Array<{ tenantId: string; slug: string; name: string; role: Role }>> {
  const members = await db.member.findMany({
    where: { userId },
    select: { role: true, organization: { select: { id: true, slug: true, name: true } } },
    orderBy: { createdAt: 'asc' },
  });
  const result: Array<{ tenantId: string; slug: string; name: string; role: Role }> = [];
  for (const m of members) {
    const role = parseRole(m.role);
    if (!role) continue; // papel desconhecido: não oferece o hotel (falha fechada)
    result.push({
      tenantId: m.organization.id,
      slug: m.organization.slug,
      name: m.organization.name,
      role,
    });
  }
  return result;
}
