const DAY_MS = 24 * 60 * 60 * 1000;

/** Dias de teste restantes, arredondados para cima (o último dia ainda conta); nunca negativo. */
export function trialDaysRemaining(trialEndsAt: Date, now: Date = new Date()): number {
  const diff = trialEndsAt.getTime() - now.getTime();
  return diff <= 0 ? 0 : Math.ceil(diff / DAY_MS);
}

export function trialLabel(days: number): string {
  if (days <= 0) return 'Teste encerrado';
  return days === 1 ? '1 dia de teste' : `${days} dias de teste`;
}
