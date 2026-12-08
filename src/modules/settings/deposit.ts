/** Política de sinal do hotel: percentual, valor fixo (centavos) ou o total. */
export interface DepositPolicy {
  type: 'PCT' | 'FIXED' | 'FULL';
  value: number;
}

/**
 * Sinal de uma reserva de `total` centavos. Tudo em inteiros: o percentual arredonda para
 * cima (o hotel nunca recebe menos que o combinado) e o resultado fica sempre entre 0 e `total`.
 */
export function depositFor(total: number, policy: DepositPolicy): number {
  if (total <= 0) return 0;
  switch (policy.type) {
    case 'FULL':
      return total;
    case 'FIXED':
      return Math.max(0, Math.min(policy.value, total));
    case 'PCT': {
      const pct = Math.max(0, policy.value);
      return Math.min(total, Math.floor((total * pct + 99) / 100));
    }
  }
}
