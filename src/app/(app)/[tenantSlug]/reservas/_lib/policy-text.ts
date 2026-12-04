import type { CancellationPolicy } from '@/modules/rates/policy';

import { POLICY_NAMES } from '../../tarifas/labels';

function days(n: number): string {
  return n === 1 ? '1 dia' : `${n} dias`;
}

function refund(pct: number): string {
  return pct === 100 ? 'reembolso integral' : `reembolso de ${pct}% do valor pago`;
}

/**
 * A política gravada na reserva, em frases para a recepção ler ao hóspede, ex.:
 * "Flexível. Cancelamento grátis até 1 dia antes da entrada. Depois disso, sem reembolso."
 */
export function describePolicy(policy: CancellationPolicy): string {
  const name = POLICY_NAMES[policy.kind];
  const { freeUntilDays: free, refundPctAfter: pct } = policy;
  if (free === 0) {
    return pct === 0
      ? `${name}. Cancelando, o valor pago não é devolvido.`
      : `${name}. Cancelando, ${refund(pct)}.`;
  }
  const after = pct === 0 ? 'sem reembolso' : refund(pct);
  return `${name}. Cancelamento grátis até ${days(free)} antes da entrada. Depois disso, ${after}.`;
}
