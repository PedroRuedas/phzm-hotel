import { recordAudit } from '@/modules/audit/audit';
import { db } from '@/server/db/client';
import { withTenant } from '@/server/db/tenant';

export type PasswordResetAuditAction =
  'auth.password_reset_requested' | 'auth.password_reset_completed';

/**
 * A auditoria exige hotel: o evento é gravado em cada hotel de que o usuário é membro, com o
 * próprio usuário como ator e metadata vazio (o e-mail é dado pessoal e não entra). Usuário sem
 * hotel não grava nada.
 */
export async function auditPasswordReset(
  userId: string,
  action: PasswordResetAuditAction,
): Promise<void> {
  const memberships = await db.member.findMany({
    where: { userId },
    select: { organizationId: true },
  });
  const tenantIds = [...new Set(memberships.map((m) => m.organizationId))];
  for (const tenantId of tenantIds) {
    await withTenant(tenantId, (tx) =>
      recordAudit(tx, { actorUserId: userId, action, entity: 'user', entityId: userId }),
    );
  }
}

/**
 * Apaga os links de redefinição ainda válidos do usuário. O Better Auth grava cada pedido em
 * `verification` com `identifier = 'reset-password:<token>'` e `value = <id do usuário>`
 * (better-auth/dist/api/routes/password.mjs, sem `storeIdentifier` configurado).
 */
export async function revokePasswordResetTokens(userId: string): Promise<void> {
  await db.verification.deleteMany({
    where: { value: userId, identifier: { startsWith: 'reset-password:' } },
  });
}
