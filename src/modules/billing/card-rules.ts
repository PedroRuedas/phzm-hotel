/**
 * Regras puras do cartão recorrente (Fase 6B, spec §5.1): data da primeira cobrança, reaproveitar
 * ou não um `PENDING`, descrição e frequência. Sem banco, sem MP e sem sessão: a ativação
 * (`card-subscription.ts`) e a varredura do worker (`billing.card-sweep`) usam as mesmas.
 */
import type { CardSubscriptionStatus, TenantStatus } from '@/generated/prisma/enums';

import { PLANS, type BillingCycle, type PlanKey } from './plans';

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
/** O cartão é cobrado 3 dias antes do vencimento (o dia do vencimento já é atraso). */
export const CARD_LEAD_DAYS = 3;
const START_BEFORE_DUE_MS = CARD_LEAD_DAYS * DAY;
/** Sem tempo até o vencimento − 3 dias, a primeira cobrança sai logo. */
const START_SOON_MS = 10 * MIN;
/** Um `PENDING` igual é reaproveitado por 24 h. */
const PENDING_REUSE_MS = DAY;
const REASON_MAX = 60;

/** `paidUntil − 3 dias`, ou agora + 10 min se essa data já passou. */
export function cardStartDate(paidUntil: Date, now: Date): Date {
  const base = paidUntil.getTime() - START_BEFORE_DUE_MS;
  return new Date(base > now.getTime() ? base : now.getTime() + START_SOON_MS);
}

/**
 * O vencimento mudou depois da criação do `PENDING` (um Pix pago, um teste estendido). A base é o
 * que conta, não o relógio: quando o `start_date` gravado veio de "agora + 10 min", o `PENDING`
 * vale enquanto o vencimento não muda.
 */
export function pendingBaseChanged(
  row: { startDate: Date; createdAt: Date },
  paidUntil: Date,
): boolean {
  const base = paidUntil.getTime() - START_BEFORE_DUE_MS;
  return base !== row.startDate.getTime() && base > row.createdAt.getTime();
}

export function canReusePending(
  row: { plan: PlanKey; cycle: BillingCycle; amount: number; startDate: Date; createdAt: Date },
  want: { plan: PlanKey; cycle: BillingCycle; amount: number; paidUntil: Date },
  now: Date,
): boolean {
  return (
    row.plan === want.plan &&
    row.cycle === want.cycle &&
    row.amount === want.amount &&
    now.getTime() - row.createdAt.getTime() < PENDING_REUSE_MS &&
    !pendingBaseChanged(row, want.paidUntil)
  );
}

export function cardReason(plan: PlanKey, cycle: BillingCycle): string {
  const reason = `Phzm Hotel – plano ${PLANS[plan].label} ${cycle === 'YEARLY' ? 'anual' : 'mensal'}`;
  return reason.slice(0, REASON_MAX);
}

/** Meses entre as cobranças: o anual é um preapproval de 12 em 12 meses. */
export function cardFrequency(cycle: BillingCycle): 1 | 12 {
  return cycle === 'YEARLY' ? 12 : 1;
}

/**
 * Cartão `AUTHORIZED` e hotel em dia (`TRIAL`/`ACTIVE`): o MP cobra sozinho, então não há Pix. A
 * página esconde o "Gerar Pix" e `createSubscriptionCharge` recusa (uma aba velha ainda chama a
 * action). Em atraso o Pix volta, com o aviso de não pagar duas vezes.
 */
export function pixBlockedByCard(
  cardStatus: CardSubscriptionStatus | null | undefined,
  tenantStatus: TenantStatus,
): boolean {
  return cardStatus === 'AUTHORIZED' && (tenantStatus === 'TRIAL' || tenantStatus === 'ACTIVE');
}

/**
 * Hotel com cartão cadastrado (`AUTHORIZED` ou `PAUSED`): em atraso, a faixa do painel e o e-mail
 * dizem que a cobrança do cartão não passou (spec §5.5). Os dois usam esta regra para não divergir.
 */
export function hasCardOnFile(cardStatus: CardSubscriptionStatus | null | undefined): boolean {
  return cardStatus === 'AUTHORIZED' || cardStatus === 'PAUSED';
}
