/**
 * Status do hotel a partir das datas da assinatura (D8). Puro: recalcula do zero, sem olhar o
 * status atual. Os dias de atraso contam no fuso do hotel.
 */
import type { TenantStatus } from '@/generated/prisma/enums';
import { diffDays, todayIn } from '@/lib/dates';

/** Último dia de PAST_DUE e de RESTRICTED (dias de atraso, o vencimento é o dia 1). */
export const PAST_DUE_UNTIL_DAY = 7;
const RESTRICTED_UNTIL_DAY = 59;

export interface SubscriptionDates {
  trialEndsAt: Date;
  currentPeriodEnd: Date | null;
}

/** O vencimento que o status usa: o fim do período pago ou, sem ele, o fim do teste. */
export function paidUntilFrom(dates: SubscriptionDates): Date {
  return dates.currentPeriodEnd ?? dates.trialEndsAt;
}

export function subscriptionState(now: Date, dates: SubscriptionDates, tz: string): TenantStatus {
  const paidUntil = paidUntilFrom(dates);
  if (now.getTime() < paidUntil.getTime()) {
    return dates.currentPeriodEnd ? 'ACTIVE' : 'TRIAL';
  }
  // O dia do vencimento (no fuso do hotel) já é o dia 1 de atraso.
  const overdueDay = diffDays(todayIn(tz, paidUntil), todayIn(tz, now)) + 1;
  if (overdueDay <= PAST_DUE_UNTIL_DAY) return 'PAST_DUE';
  if (overdueDay <= RESTRICTED_UNTIL_DAY) return 'RESTRICTED';
  return 'SUSPENDED';
}
