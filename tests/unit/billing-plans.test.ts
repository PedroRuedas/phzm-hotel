import { describe, expect, it } from 'vitest';

import {
  chargeAmount,
  PLANS,
  ROOM_TOLERANCE,
  roomLimit,
  smallestPlanFor,
  TRIAL_DAYS,
} from '@/modules/billing/plans';

describe('planos', () => {
  it('tem os valores do roadmap', () => {
    expect(PLANS.ESSENCIAL).toMatchObject({ rooms: 10, monthly: 9900 });
    expect(PLANS.POUSADA).toMatchObject({ rooms: 25, monthly: 19900 });
    expect(PLANS.HOTEL).toMatchObject({ rooms: 50, monthly: 34900 });
    expect(ROOM_TOLERANCE).toBe(2);
    expect(TRIAL_DAYS).toBe(30);
  });

  it('chargeAmount: mensal, anual = 10x e fundador -50% arredondado para baixo', () => {
    expect(chargeAmount('POUSADA', 'MONTHLY', false)).toBe(19900);
    expect(chargeAmount('HOTEL', 'YEARLY', false)).toBe(349000);
    expect(chargeAmount('ESSENCIAL', 'MONTHLY', true)).toBe(4950);
    expect(chargeAmount('POUSADA', 'YEARLY', true)).toBe(99500);
  });

  it('roomLimit: plano + 2 fora do teste; no teste, o maior plano + 2', () => {
    expect(roomLimit('ESSENCIAL', 'ACTIVE')).toBe(12);
    expect(roomLimit('ESSENCIAL', 'TRIAL')).toBe(52);
    expect(roomLimit('POUSADA', 'RESTRICTED')).toBe(27);
  });

  it('smallestPlanFor: o menor plano que cabe (sem tolerância); acima de tudo, HOTEL', () => {
    expect(smallestPlanFor(0)).toBe('ESSENCIAL');
    expect(smallestPlanFor(10)).toBe('ESSENCIAL');
    expect(smallestPlanFor(11)).toBe('POUSADA');
    expect(smallestPlanFor(25)).toBe('POUSADA');
    expect(smallestPlanFor(26)).toBe('HOTEL');
    expect(smallestPlanFor(60)).toBe('HOTEL');
  });
});
