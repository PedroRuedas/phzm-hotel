import { describe, expect, it } from 'vitest';

import {
  canReusePending,
  cardFrequency,
  cardReason,
  cardStartDate,
  pendingBaseChanged,
} from '@/modules/billing/card-subscription';
import { hasCardOnFile, pixBlockedByCard } from '@/modules/billing/card-rules';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

describe('cardStartDate', () => {
  const paidUntil = new Date('2027-01-10T03:00:00.000Z');

  it('três dias antes do vencimento, quando ainda está no futuro', () => {
    expect(cardStartDate(paidUntil, new Date('2027-01-01T12:00:00.000Z'))).toEqual(
      new Date('2027-01-07T03:00:00.000Z'),
    );
  });

  it('agora + 10 min quando os três dias antes já passaram', () => {
    const now = new Date('2027-01-08T12:00:00.000Z');
    expect(cardStartDate(paidUntil, now)).toEqual(new Date(now.getTime() + 10 * MIN));
  });

  it('agora + 10 min com o vencimento no passado (hotel em atraso)', () => {
    const now = new Date('2027-01-20T12:00:00.000Z');
    expect(cardStartDate(paidUntil, now)).toEqual(new Date(now.getTime() + 10 * MIN));
  });
});

describe('pendingBaseChanged', () => {
  const paidUntil = new Date('2027-01-10T03:00:00.000Z');
  const base = new Date(paidUntil.getTime() - 3 * DAY);

  it('falso quando o start_date gravado é o vencimento − 3 dias', () => {
    const row = { startDate: base, createdAt: new Date('2027-01-01T12:00:00.000Z') };
    expect(pendingBaseChanged(row, paidUntil)).toBe(false);
  });

  it('falso com start_date = criação + 10 min e o vencimento − 3 dias antes da criação', () => {
    const createdAt = new Date('2027-01-08T12:00:00.000Z');
    const row = { startDate: new Date(createdAt.getTime() + 10 * MIN), createdAt };
    expect(pendingBaseChanged(row, paidUntil)).toBe(false);
  });

  it('verdadeiro depois de o vencimento ganhar um mês', () => {
    const row = { startDate: base, createdAt: new Date('2027-01-01T12:00:00.000Z') };
    expect(pendingBaseChanged(row, new Date('2027-02-10T03:00:00.000Z'))).toBe(true);
  });

  it('verdadeiro quando o hotel em atraso paga por Pix e o vencimento volta ao futuro', () => {
    const createdAt = new Date('2027-01-08T12:00:00.000Z');
    const row = { startDate: new Date(createdAt.getTime() + 10 * MIN), createdAt };
    expect(pendingBaseChanged(row, new Date('2027-02-10T03:00:00.000Z'))).toBe(true);
  });
});

describe('canReusePending', () => {
  const paidUntil = new Date('2027-01-10T03:00:00.000Z');
  const createdAt = new Date('2027-01-01T12:00:00.000Z');
  const row = {
    plan: 'POUSADA' as const,
    cycle: 'MONTHLY' as const,
    amount: 19900,
    startDate: new Date(paidUntil.getTime() - 3 * DAY),
    createdAt,
  };
  const want = { plan: 'POUSADA' as const, cycle: 'MONTHLY' as const, amount: 19900, paidUntil };

  it('verdadeiro com tudo igual e criado há 23 h', () => {
    expect(canReusePending(row, want, new Date(createdAt.getTime() + 23 * HOUR))).toBe(true);
  });

  it('verdadeiro com start_date = criação + 10 min e o mesmo vencimento, 40 min depois', () => {
    const late = new Date('2027-01-12T12:00:00.000Z'); // hotel PAST_DUE
    const pending = { ...row, createdAt: late, startDate: new Date(late.getTime() + 10 * MIN) };
    expect(canReusePending(pending, want, new Date(late.getTime() + 40 * MIN))).toBe(true);
  });

  it('falso com 25 h', () => {
    expect(canReusePending(row, want, new Date(createdAt.getTime() + 25 * HOUR))).toBe(false);
  });

  it('falso com valor, plano ou ciclo diferentes', () => {
    const now = new Date(createdAt.getTime() + HOUR);
    expect(canReusePending(row, { ...want, amount: 9950 }, now)).toBe(false);
    expect(canReusePending(row, { ...want, plan: 'HOTEL' }, now)).toBe(false);
    expect(canReusePending(row, { ...want, cycle: 'YEARLY' }, now)).toBe(false);
  });

  it('falso com o vencimento estendido depois da criação', () => {
    const extended = { ...want, paidUntil: new Date('2027-02-10T03:00:00.000Z') };
    expect(canReusePending(row, extended, new Date(createdAt.getTime() + HOUR))).toBe(false);
  });
});

describe('cardReason e cardFrequency', () => {
  it('cabe em 60 caracteres e diz o plano e o ciclo', () => {
    for (const plan of ['ESSENCIAL', 'POUSADA', 'HOTEL'] as const) {
      for (const cycle of ['MONTHLY', 'YEARLY'] as const) {
        expect(cardReason(plan, cycle).length).toBeLessThanOrEqual(60);
      }
    }
    expect(cardReason('POUSADA', 'YEARLY')).toBe('Phzm Hotel – plano Pousada anual');
    expect(cardReason('ESSENCIAL', 'MONTHLY')).toBe('Phzm Hotel – plano Essencial mensal');
  });

  it('mensal a cada 1 mês, anual a cada 12', () => {
    expect(cardFrequency('MONTHLY')).toBe(1);
    expect(cardFrequency('YEARLY')).toBe(12);
  });
});

describe('pixBlockedByCard', () => {
  it('só com o cartão AUTHORIZED e o hotel em dia', () => {
    expect(pixBlockedByCard('AUTHORIZED', 'TRIAL')).toBe(true);
    expect(pixBlockedByCard('AUTHORIZED', 'ACTIVE')).toBe(true);
    for (const late of ['PAST_DUE', 'RESTRICTED', 'SUSPENDED'] as const) {
      expect(pixBlockedByCard('AUTHORIZED', late)).toBe(false);
    }
    for (const card of ['PENDING', 'PAUSED', 'CANCELLED', null, undefined] as const) {
      expect(pixBlockedByCard(card, 'ACTIVE')).toBe(false);
    }
  });
});

describe('hasCardOnFile', () => {
  it('AUTHORIZED ou PAUSED: a faixa e o e-mail de atraso falam do cartão', () => {
    expect(hasCardOnFile('AUTHORIZED')).toBe(true);
    expect(hasCardOnFile('PAUSED')).toBe(true);
    for (const card of ['PENDING', 'CANCELLED', null, undefined] as const) {
      expect(hasCardOnFile(card)).toBe(false);
    }
  });
});
