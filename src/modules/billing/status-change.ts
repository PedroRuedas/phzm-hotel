/**
 * Mudança de status da assinatura (Fase 6B, spec §5.5): o único lugar que audita
 * `subscription.status_changed` e grava o e-mail de atraso na outbox, na transação de quem mudou
 * o status (tick, `extendTrial`, aprovação de cobrança). Sem dado pessoal.
 */
import type { TenantStatus } from '@/generated/prisma/enums';
import { recordAudit } from '@/modules/audit/audit';
import type { TenantTx } from '@/server/db/tenant';

import { enqueueBillingNotification, statusKey } from './notifications';

/** Com o cartão `AUTHORIZED`, o e-mail de `PAST_DUE` espera a cobrança automática por 48 h. */
export const CARD_PAST_DUE_GRACE_MS = 48 * 60 * 60 * 1000;

export async function recordStatusChange(
  tx: TenantTx,
  tenantId: string,
  change: { from: TenantStatus; to: TenantStatus; paidUntil: Date; actorUserId: string | null },
): Promise<void> {
  await recordAudit(tx, {
    actorUserId: change.actorUserId,
    action: 'subscription.status_changed',
    entity: 'tenant',
    entityId: tenantId,
    metadata: { from: change.from, to: change.to },
  });
  // Só os estados de atraso avisam o Dono por e-mail.
  const kind = change.to;
  if (kind !== 'PAST_DUE' && kind !== 'RESTRICTED' && kind !== 'SUSPENDED') return;

  let nextAttemptAt: Date | undefined;
  if (kind === 'PAST_DUE') {
    const subscription = await tx.subscription.findUnique({
      where: { tenantId },
      select: { cardPreapproval: { select: { status: true } } },
    });
    if (subscription?.cardPreapproval?.status === 'AUTHORIZED') {
      nextAttemptAt = new Date(change.paidUntil.getTime() + CARD_PAST_DUE_GRACE_MS);
    }
  }
  await enqueueBillingNotification(
    tx,
    tenantId,
    kind,
    statusKey(kind, change.paidUntil),
    { paidUntil: change.paidUntil.toISOString() },
    nextAttemptAt ? { nextAttemptAt } : undefined,
  );
}
