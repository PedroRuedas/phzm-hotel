import type { CancellationPolicy } from '@/modules/rates/policy';
import type { PriceRuleKind } from '@/modules/rates/quote';

/** Na ordem em que o dono costuma pensar (a precedência real está na ajuda do formulário). */
export const RULE_KIND_LABELS: Record<PriceRuleKind, string> = {
  WEEKEND: 'Fim de semana',
  HOLIDAY: 'Feriado',
  SEASON: 'Temporada',
  DATE_OVERRIDE: 'Data específica',
};

/** 0 = domingo, como no domínio. */
export const WEEKDAY_LABELS = [
  'Domingo',
  'Segunda',
  'Terça',
  'Quarta',
  'Quinta',
  'Sexta',
  'Sábado',
] as const;

export const POLICY_NAMES: Record<CancellationPolicy['kind'], string> = {
  FLEXIBLE: 'Flexível',
  MODERATE: 'Moderada',
  NON_REFUNDABLE: 'Não reembolsável',
};

/** "Flexível: reembolso total até 1 dia antes". Recebe a política (vinda do servidor). */
export function policyLabel(policy: CancellationPolicy): string {
  const name = POLICY_NAMES[policy.kind];
  if (policy.kind === 'NON_REFUNDABLE') return name;
  const days = policy.freeUntilDays === 1 ? '1 dia' : `${policy.freeUntilDays} dias`;
  const after = policy.refundPctAfter > 0 ? `, depois ${policy.refundPctAfter}%` : '';
  return `${name}: reembolso total até ${days} antes${after}`;
}
