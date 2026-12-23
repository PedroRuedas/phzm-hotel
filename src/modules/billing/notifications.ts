/**
 * Outbox dos e-mails de cobrança (Fase 6B, spec §5.5): a função que grava a notificação na mesma
 * transação do evento e as chaves de deduplicação. Quem envia é o job `billing.notify`.
 */
import type { BillingNotificationKind, PlanKey, TenantStatus } from '@/generated/prisma/enums';
import { diffDays, todayIn } from '@/lib/dates';
import type { TenantTx } from '@/server/db/tenant';

/** O que a notificação guarda. Nada pessoal: sem e-mail, nome ou documento. */
export type BillingNotificationData = {
  paidUntil?: string;
  amount?: number;
  periodEnd?: string;
  plan?: PlanKey;
  version?: string;
  effectiveAt?: string;
  days?: 1 | 3 | 7;
};

export type DueSoonDays = 1 | 3 | 7;

/**
 * Grava a notificação; `on conflict (tenant_id, dedupe_key) do nothing`. Devolve `true` se entrou.
 */
export async function enqueueBillingNotification(
  tx: TenantTx,
  tenantId: string,
  kind: BillingNotificationKind,
  dedupeKey: string,
  data: BillingNotificationData,
  opts?: { nextAttemptAt?: Date; status?: 'PENDING' | 'SKIPPED' },
): Promise<boolean> {
  const { count } = await tx.billingNotification.createMany({
    data: [
      {
        tenantId,
        kind,
        dedupeKey,
        data,
        status: opts?.status ?? 'PENDING',
        ...(opts?.nextAttemptAt ? { nextAttemptAt: opts.nextAttemptAt } : {}),
      },
    ],
    skipDuplicates: true,
  });
  return count === 1;
}

export function dueKey(paidUntil: Date, days: DueSoonDays): string {
  return `due:${paidUntil.toISOString()}:${days}`;
}

export function statusKey(to: TenantStatus, paidUntil: Date): string {
  return `status:${to}:${paidUntil.toISOString()}`;
}

export function paidKey(subscriptionPaymentId: string): string {
  return `paid:${subscriptionPaymentId}`;
}

export function cardFailedKey(authorizedPaymentId: string): string {
  return `card_failed:${authorizedPaymentId}`;
}

export function cardCancelledKey(preapprovalId: string): string {
  return `card_cancelled:${preapprovalId}`;
}

export function termsKey(version: string): string {
  return `terms:${version}`;
}

/**
 * Menor limiar de "vence em breve" que vale hoje: dias de calendário no fuso do hotel entre hoje
 * e a data local do vencimento. Venceu ou vence hoje → `null`; 1 → 1; 2 a 3 → 3; 4 a 7 → 7.
 */
export function dueSoonThreshold(paidUntil: Date, now: Date, tz: string): DueSoonDays | null {
  const days = diffDays(todayIn(tz, now), todayIn(tz, paidUntil));
  if (days <= 0) return null;
  if (days === 1) return 1;
  if (days <= 3) return 3;
  if (days <= 7) return 7;
  return null;
}
