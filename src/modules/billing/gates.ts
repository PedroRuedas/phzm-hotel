/**
 * Portões da assinatura (Fase 6A). Cada portão roda dentro da transação do chamador (`withTenant`).
 */
import type { ReservationStatus, TenantStatus } from '@/generated/prisma/enums';
import { roomLimit } from '@/modules/billing/plans';
import type { TenantTx } from '@/server/db/tenant';

export class RoomLimitError extends Error {
  constructor(
    public readonly limit: number,
    message = `Seu plano permite até ${limit} quartos. Troque de plano para cadastrar mais.`,
  ) {
    super(message);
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

/** Em `RESTRICTED` e `SUSPENDED` o hotel não cria reserva nova (balcão nem vitrine). */
export function canCreateReservations(status: TenantStatus): boolean {
  return status !== 'RESTRICTED' && status !== 'SUSPENDED';
}

/** Em `SUSPENDED` o painel fica só para consulta (D4). */
export function isPanelLocked(status: TenantStatus): boolean {
  return status === 'SUSPENDED';
}

export class SubscriptionRestrictedError extends Error {
  readonly code = 'SUBSCRIPTION_RESTRICTED' as const;
  constructor() {
    super('Reservas novas estão pausadas até a assinatura ser regularizada.');
    this.name = 'SubscriptionRestrictedError';
  }
}

export class SubscriptionSuspendedError extends Error {
  readonly code = 'SUBSCRIPTION_SUSPENDED' as const;
  constructor() {
    super('Assinatura suspensa. Só o dono pode reativar, na página Assinatura.');
    this.name = 'SubscriptionSuspendedError';
  }
}

/** Lança `SubscriptionRestrictedError` se o hotel não pode criar reserva agora (na transação). */
export async function assertCanCreateReservations(tx: TenantTx, tenantId: string): Promise<void> {
  const tenant = await tx.tenant.findUniqueOrThrow({
    where: { id: tenantId },
    select: { status: true },
  });
  if (!canCreateReservations(tenant.status)) throw new SubscriptionRestrictedError();
}

/** A exceção de escrita no suspenso vale para o hóspede hospedado e os acertos financeiros após a saída.
 * Chamar após travar a reserva, antes de qualquer escrita.
 */
export async function assertCanSettleReservation(
  tx: TenantTx,
  tenantId: string,
  status: ReservationStatus,
  { allowCheckedOut = false }: { allowCheckedOut?: boolean } = {},
): Promise<void> {
  if (status === 'CHECKED_IN' || (status === 'CHECKED_OUT' && allowCheckedOut)) return;
  const tenant = await tx.tenant.findUniqueOrThrow({
    where: { id: tenantId },
    select: { status: true },
  });
  if (isPanelLocked(tenant.status)) throw new SubscriptionSuspendedError();
}
