/**
 * Portões da assinatura (Fase 6A). Cada portão roda dentro da transação do chamador (`withTenant`).
 */
import { roomLimit } from '@/modules/billing/plans';
import type { TenantTx } from '@/server/db/tenant';

export class RoomLimitError extends Error {
  constructor(public readonly limit: number) {
    super(`Seu plano permite até ${limit} quartos. Troque de plano para cadastrar mais.`);
    this.name = 'RoomLimitError';
  }
}

/**
 * Recusa quando os quartos ativos mais `extra` passam do limite do plano (com tolerância).
 * Sem assinatura, vale `POUSADA` com o status atual do hotel (D5).
 */
export async function assertRoomCapacity(
  tx: TenantTx,
  tenantId: string,
  extra: number,
): Promise<void> {
  // Serializa criações simultâneas do mesmo hotel: sem isto, duas no limite passariam juntas.
  await tx.$queryRaw`select id from tenant where id = ${tenantId}::uuid for update`;
  const tenant = await tx.tenant.findUniqueOrThrow({
    where: { id: tenantId },
    select: { status: true },
  });
  const subscription = await tx.subscription.findUnique({
    where: { tenantId },
    select: { plan: true },
  });
  const limit = roomLimit(subscription?.plan ?? 'POUSADA', tenant.status);
  const active = await tx.room.count({ where: { tenantId, active: true } });
  if (active + extra > limit) throw new RoomLimitError(limit);
}
