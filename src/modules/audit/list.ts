import { z } from 'zod';

import type { Prisma } from '@/generated/prisma/client';
import { requireMembership } from '@/server/auth/session';
import { withTenant } from '@/server/db/tenant';

const PAGE_SIZE = 50;

export const auditFiltersSchema = z.object({
  action: z
    .string()
    .trim()
    .max(64)
    .regex(/^(?:[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*)?$/)
    .optional()
    .transform((value) => value || undefined),
  entity: z
    .string()
    .trim()
    .max(64)
    .optional()
    .transform((value) => value || undefined),
  page: z
    .union([z.number(), z.string().regex(/^\d+$/).transform(Number)])
    .pipe(
      z
        .number()
        .int()
        .min(1)
        .max(Math.floor(Number.MAX_SAFE_INTEGER / PAGE_SIZE)),
    )
    .default(1),
});

export type AuditFilters = z.input<typeof auditFiltersSchema>;

/** Consulta somente leitura, inclusive quando a assinatura está suspensa. */
export async function listAuditLogs(
  headers: Headers,
  tenantSlug: string,
  filters: AuditFilters = {},
) {
  const { tenantId } = await requireMembership(headers, tenantSlug, 'settings.manage', {
    allowWhenSuspended: true,
  });
  const { action, entity, page } = auditFiltersSchema.parse(filters);

  return withTenant(tenantId, async (tx) => {
    const where: Prisma.AuditLogWhereInput = {
      tenantId,
      entity,
      // Categorias como room incluem room_type. Uma ação com ponto é exata.
      action: action?.includes('.')
        ? action
        : action
          ? { startsWith: action.replaceAll('_', '\\_') }
          : undefined,
    };
    const total = await tx.auditLog.count({ where });
    const skip = (page - 1) * PAGE_SIZE;
    const rows =
      skip < total
        ? await tx.auditLog.findMany({
            where,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            skip,
            take: PAGE_SIZE,
            select: {
              id: true,
              actorUserId: true,
              action: true,
              entity: true,
              entityId: true,
              createdAt: true,
            },
          })
        : [];

    const actorIds = [
      ...new Set(rows.flatMap((row) => (row.actorUserId ? [row.actorUserId] : []))),
    ];
    const users = await tx.user.findMany({
      where: { id: { in: actorIds } },
      select: { id: true, name: true },
    });
    const names = new Map(users.map((user) => [user.id, user.name]));

    return {
      items: rows.map((row) => ({
        ...row,
        actorName:
          row.actorUserId === null ? 'Sistema' : (names.get(row.actorUserId) ?? 'Usuário removido'),
      })),
      total,
      page,
      hasPrev: page > 1,
      hasNext: skip + PAGE_SIZE < total,
    };
  });
}
