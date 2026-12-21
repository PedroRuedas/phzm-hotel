/**
 * Texto de preço da landing (Fase 6A). Puro. Os valores vêm de `plans.ts`, nunca digitados.
 */
import { chargeAmount, type BillingCycle, type PlanKey } from './plans';

/** Centavos em "R$ 1.990" (sem centavos quando redondo) ou "R$ 99,50". */
export function formatBRL(cents: number): string {
  const reais = Math.floor(cents / 100);
  const rest = cents % 100;
  const int = String(reais).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `R$ ${int}${rest ? `,${String(rest).padStart(2, '0')}` : ''}`;
}

/** "R$ 199/mês" ou "R$ 1.990/ano". Sem desconto de fundador: ele é só uma nota. */
export function priceLabel(plan: PlanKey, cycle: BillingCycle): string {
  return `${formatBRL(chargeAmount(plan, cycle, false))}/${cycle === 'YEARLY' ? 'ano' : 'mês'}`;
}
