/**
 * Regra pura de reembolso. O chamador converte o instante do cancelamento em `cancelledOn`
 * com `todayIn(timezone do hotel)`: a fronteira do prazo é o dia local, não o UTC.
 */
import { diffDays, type LocalDate } from '@/lib/dates';
import type { CancellationPolicy } from '@/modules/rates/policy';

export function refundFor(args: {
  policy: CancellationPolicy;
  paid: number;
  checkIn: LocalDate;
  cancelledOn: LocalDate;
  byHotel: boolean;
}): { amount: number; pct: number; free: boolean } {
  const { policy, paid, checkIn, cancelledOn, byHotel } = args;
  // Não reembolsável nunca devolve por conta do hóspede (freeUntilDays 0 não pode virar 100%).
  const free =
    byHotel ||
    (policy.kind !== 'NON_REFUNDABLE' && diffDays(cancelledOn, checkIn) >= policy.freeUntilDays);
  const pct = free ? 100 : policy.refundPctAfter;
  const amount = paid <= 0 ? 0 : Math.floor((paid * pct) / 100);
  return { amount, pct, free: pct === 100 };
}
