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

/** Frase da faixa quando o hotel tem cobrança automática no cartão e está em atraso (6B). */
export const CARD_BANNER =
  'A cobrança no cartão não passou. Atualize o cartão no Mercado Pago ou pague por Pix.';

/**
 * Texto da faixa do painel; `null` quando não há aviso (teste e em dia). Com cartão autorizado
 * (`hasCard`), o atraso quer dizer que a cobrança do cartão não passou: a faixa diz isso.
 */
export function bannerFor(
  status: TenantStatus,
  paidUntil: Date,
  tz: string,
  opts: { hasCard?: boolean } = {},
): string | null {
  const card = opts.hasCard === true;
  switch (status) {
    case 'PAST_DUE':
      return `${card ? CARD_BANNER : `Sua assinatura venceu em ${dueLabel(paidUntil, tz)}.`} Pague até ${payByLabel(paidUntil, tz)} para não pausar as reservas novas.`;
    case 'RESTRICTED':
      return `Reservas novas estão pausadas. ${card ? CARD_BANNER : 'Pague a assinatura para liberar.'}`;
    case 'SUSPENDED':
      return `Assinatura suspensa: o painel está só para consulta. ${card ? CARD_BANNER : 'Pague para voltar a usar tudo.'}`;
    default:
      return null;
  }
}

export type PaymentMethod = 'PIX_MP' | 'MANUAL' | 'CARD_MP';
export type PaymentStatus = 'PENDING' | 'APPROVED' | 'EXPIRED' | 'CANCELLED';

const METHOD_LABEL: Record<PaymentMethod, string> = {
  PIX_MP: 'Pix',
  MANUAL: 'Pix manual',
  CARD_MP: 'Cartão',
};

const PAYMENT_STATUS_LABEL: Record<PaymentStatus, string> = {
  PENDING: 'Aguardando pagamento',
  APPROVED: 'Pago',
  EXPIRED: 'Vencido',
  CANCELLED: 'Cancelado',
};

/** Como o pagamento foi feito, no histórico da página "Assinatura". */
export function paymentMethodLabel(method: PaymentMethod): string {
  return METHOD_LABEL[method];
}

/** Status no histórico: estorno e contestação (só no cartão) valem mais que o status. */
export function paymentStatusLabel(row: {
  status: PaymentStatus;
  reversalStatus: string | null;
}): string {
  if (row.reversalStatus === 'refunded') return 'Estornado';
  if (row.reversalStatus === 'charged_back' || row.reversalStatus === 'in_mediation') {
    return 'Contestado';
  }
  return PAYMENT_STATUS_LABEL[row.status];
}
