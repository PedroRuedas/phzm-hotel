import { z } from 'zod';

import type { TenantTx } from '@/server/db/tenant';

const MAX_METADATA_BYTES = 8 * 1024;

export class MissingTenantContextError extends Error {
  constructor() {
    super('recordAudit exige um contexto de tenant (use withTenant).');
    this.name = 'MissingTenantContextError';
  }
}

const auditEntrySchema = z.object({
  actorUserId: z.string().min(1).max(128).nullable(),
  // Ex.: `guest.viewed`, `tenant.created`: segmentos minúsculos separados por ponto.
  action: z
    .string()
    .max(64)
    .regex(/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/),
  entity: z.string().min(1).max(64),
  entityId: z.string().min(1).max(128).optional(),
  metadata: z
    .record(z.string(), z.unknown())
    .refine((value) => Buffer.byteLength(JSON.stringify(value), 'utf8') <= MAX_METADATA_BYTES, {
      message: 'metadata excede 8 KB',
    })
    .optional(),
  ip: z.string().min(1).max(64).optional(),
});

export type AuditEntry = z.input<typeof auditEntrySchema>;

/**
 * Grava uma entrada no log de auditoria na MESMA transação da ação auditada.
 * O tenant não é parâmetro: vem de `app.tenant_id`, definido por `withTenant`,
 * então um chamador não consegue auditar em outro tenant (e o WITH CHECK do RLS
 * reforça isso). A tabela é append-only para o papel da aplicação (migration
 * `audit_append_only`).
 */
export async function recordAudit(tx: TenantTx, rawEntry: AuditEntry): Promise<void> {
  const entry = auditEntrySchema.parse(rawEntry);

  const ctx = await tx.$queryRaw<{ tenant_id: string | null }[]>`
    select nullif(current_setting('app.tenant_id', true), '') as tenant_id`;
  const tenantId = ctx[0]?.tenant_id;
  if (!tenantId) throw new MissingTenantContextError();

  await tx.auditLog.create({
    data: {
      tenantId,
      actorUserId: entry.actorUserId,
      action: entry.action,
      entity: entry.entity,
      entityId: entry.entityId ?? null,
      metadata: (entry.metadata ?? {}) as object,
      ip: entry.ip ?? null,
    },
  });
}
