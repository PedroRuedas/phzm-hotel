/**
 * Textos do estado da assinatura (Fase 6A): a linha da página "Assinatura" e a faixa do painel.
 * Puro. As datas saem no fuso do hotel, em DD/MM.
 */
import type { TenantStatus } from '@/generated/prisma/enums';
import { addDays, todayIn, type LocalDate } from '@/lib/dates';

import { PAST_DUE_UNTIL_DAY } from './state';

/** No teste vale o fim do teste; nos outros estados, o fim do período pago (ou do teste, se nunca pagou). */
export function paidUntilOf(
  status: TenantStatus,
  trialEndsAt: Date,
  currentPeriodEnd: Date | null,
): Date {
  return status === 'TRIAL' ? trialEndsAt : (currentPeriodEnd ?? trialEndsAt);
}

function dayMonth(day: LocalDate): string {
  const [, month, date] = day.split('-');
  return `${date}/${month}`;
}

/** DD/MM do vencimento, no fuso do hotel. */
export function dueLabel(paidUntil: Date, tz: string): string {
  return dayMonth(todayIn(tz, paidUntil));
}

/**
 * DD/MM do "pague até": o último dia de `PAST_DUE`. O vencimento é o dia 1 de atraso
 * (`state.ts`), então é o vencimento mais `PAST_DUE_UNTIL_DAY - 1` dias.
 */
export function payByLabel(paidUntil: Date, tz: string): string {
  return dayMonth(addDays(todayIn(tz, paidUntil), PAST_DUE_UNTIL_DAY - 1));
}

/** DD/MM do primeiro dia de `RESTRICTED` (reservas novas pausadas): o dia seguinte ao "pague até". */
export function pausedSinceLabel(paidUntil: Date, tz: string): string {
  return dayMonth(addDays(todayIn(tz, paidUntil), PAST_DUE_UNTIL_DAY));
}

/** O estado em palavras, para a página "Assinatura". */
export function statusText(status: TenantStatus, paidUntil: Date, tz: string): string {
  switch (status) {
    case 'TRIAL':
      return `Em teste até ${dueLabel(paidUntil, tz)}`;
    case 'ACTIVE':
      return `Ativa até ${dueLabel(paidUntil, tz)}`;
    case 'PAST_DUE':
      return `Venceu em ${dueLabel(paidUntil, tz)}`;
    case 'RESTRICTED':
      return `Reservas pausadas desde ${pausedSinceLabel(paidUntil, tz)}`;
    case 'SUSPENDED':
      return 'Suspensa';
  }
}

/** Texto da faixa do painel; `null` quando não há aviso (teste e em dia). */
export function bannerFor(status: TenantStatus, paidUntil: Date, tz: string): string | null {
  switch (status) {
    case 'PAST_DUE':
      return `Sua assinatura venceu em ${dueLabel(paidUntil, tz)}. Pague até ${payByLabel(paidUntil, tz)} para não pausar as reservas novas.`;
    case 'RESTRICTED':
      return 'Reservas novas estão pausadas. Pague a assinatura para liberar.';
    case 'SUSPENDED':
      return 'Assinatura suspensa: o painel está só para consulta. Pague para voltar a usar tudo.';
    default:
      return null;
  }
}
