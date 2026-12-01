import { describe, expect, it } from 'vitest';

import { trialDaysRemaining, trialLabel } from '@/modules/tenants/trial';

const DAY = 24 * 60 * 60 * 1000;
const now = new Date('2026-12-01T15:00:00Z');

describe('trialDaysRemaining', () => {
  it('conta 30 dias logo após o cadastro', () => {
    expect(trialDaysRemaining(new Date(now.getTime() + 30 * DAY), now)).toBe(30);
  });

  it('arredonda frações para cima (ainda há teste no último dia)', () => {
    expect(trialDaysRemaining(new Date(now.getTime() + 29 * DAY + 60_000), now)).toBe(30);
    expect(trialDaysRemaining(new Date(now.getTime() + 60_000), now)).toBe(1);
  });

  it('nunca é negativo', () => {
    expect(trialDaysRemaining(now, now)).toBe(0);
    expect(trialDaysRemaining(new Date(now.getTime() - 5 * DAY), now)).toBe(0);
  });
});

describe('trialLabel', () => {
  it('usa plural, singular e encerrado em pt-BR', () => {
    expect(trialLabel(30)).toBe('30 dias de teste');
    expect(trialLabel(1)).toBe('1 dia de teste');
    expect(trialLabel(0)).toBe('Teste encerrado');
  });
});
