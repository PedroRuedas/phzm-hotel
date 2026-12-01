import type { PrismaClient } from '@/generated/prisma/client';

import { db } from './client';

/** Cliente da transação interativa, já com `app.tenant_id` definido. */
export type TenantTx = Parameters<Parameters<PrismaClient['$transaction']>[0]>[0];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class InvalidTenantIdError extends Error {
  constructor() {
    super('tenantId inválido: esperado um UUID.');
    this.name = 'InvalidTenantIdError';
  }
}

/**
 * Único ponto de acesso a dados de tenant. Abre uma transação, define
 * `app.tenant_id` (escopo da transação: `set_config(..., true)`) e executa `fn`.
 * As policies de RLS filtram tudo por esse valor.
 */
export async function withTenant<T>(
  tenantId: string,
  fn: (tx: TenantTx) => Promise<T>,
  client: PrismaClient = db,
): Promise<T> {
  if (!UUID_RE.test(tenantId)) throw new InvalidTenantIdError();
  return client.$transaction(async (tx) => {
    await tx.$executeRaw`select set_config('app.tenant_id', ${tenantId}::text, true)`;
    return fn(tx);
  });
}
