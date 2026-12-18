/**
 * Planos da assinatura (Fase 6A). Puro: sem banco e sem relógio. Valores em centavos.
 */
import type { TenantStatus } from '@/generated/prisma/enums';

export type PlanKey = 'ESSENCIAL' | 'POUSADA' | 'HOTEL';
export type BillingCycle = 'MONTHLY' | 'YEARLY';

export const PLANS: Record<PlanKey, { label: string; rooms: number; monthly: number }> = {
  ESSENCIAL: { label: 'Essencial', rooms: 10, monthly: 9900 },
  POUSADA: { label: 'Pousada', rooms: 25, monthly: 19900 },
  HOTEL: { label: 'Hotel', rooms: 50, monthly: 34900 },
};

/** Do menor para o maior: a ordem em que `smallestPlanFor` procura. */
const PLAN_ORDER: readonly PlanKey[] = ['ESSENCIAL', 'POUSADA', 'HOTEL'];

/** Quartos ativos além do plano que ainda são aceitos. */
export const ROOM_TOLERANCE = 2;
export const TRIAL_DAYS = 30;
/** O anual custa 10 mensalidades. */
const YEARLY_MONTHS = 10;

/** Valor da cobrança em centavos. Fundador paga metade, arredondada para baixo. */
export function chargeAmount(plan: PlanKey, cycle: BillingCycle, founder: boolean): number {
  const base = PLANS[plan].monthly * (cycle === 'YEARLY' ? YEARLY_MONTHS : 1);
  return founder ? Math.floor(base / 2) : base;
}

/** Quartos ativos permitidos. No teste vale o maior plano, para o hotel montar tudo (D5). */
export function roomLimit(plan: PlanKey, status: TenantStatus): number {
  const rooms = status === 'TRIAL' ? PLANS.HOTEL.rooms : PLANS[plan].rooms;
  return rooms + ROOM_TOLERANCE;
}

/** O menor plano cujo número de quartos comporta os ativos (sem tolerância). Acima de todos, o maior. */
export function smallestPlanFor(activeRooms: number): PlanKey {
  return PLAN_ORDER.find((p) => PLANS[p].rooms >= activeRooms) ?? 'HOTEL';
}
