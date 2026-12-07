import { describe, expect, it } from 'vitest';

import { parseLocalDate } from '@/lib/dates';
import { refundFor } from '@/modules/booking/refund-policy';
import { CANCELLATION_TEMPLATES } from '@/modules/rates/policy';

const checkIn = parseLocalDate('2026-12-20');
const on = (d: string) => parseLocalDate(d);

describe('refundFor', () => {
  const flex = CANCELLATION_TEMPLATES.FLEXIBLE;
  const mod = CANCELLATION_TEMPLATES.MODERATE;
  const nr = CANCELLATION_TEMPLATES.NON_REFUNDABLE;

  it.each([
    ['flexível, 1 dia antes', flex, '2026-12-19', 10000, 10000, 100, true],
    ['flexível, no próprio dia', flex, '2026-12-20', 10000, 0, 0, false],
    ['flexível, depois do check-in', flex, '2026-12-22', 10000, 0, 0, false],
    ['moderada, 7 dias antes', mod, '2026-12-13', 10000, 10000, 100, true],
    ['moderada, 6 dias antes', mod, '2026-12-14', 10000, 5000, 50, false],
    ['moderada, 6 dias antes, valor ímpar (floor)', mod, '2026-12-14', 10001, 5000, 50, false],
    ['não reembolsável, com antecedência', nr, '2026-11-01', 10000, 0, 0, false],
    ['não reembolsável, no dia', nr, '2026-12-20', 10000, 0, 0, false],
  ])('%s', (_n, policy, cancelledOn, paid, amount, pct, free) => {
    expect(
      refundFor({ policy, paid, checkIn, cancelledOn: on(cancelledOn), byHotel: false }),
    ).toEqual({ amount, pct, free });
  });

  it('byHotel dá 100% em qualquer política', () => {
    for (const policy of [flex, mod, nr]) {
      expect(
        refundFor({ policy, paid: 9999, checkIn, cancelledOn: on('2026-12-20'), byHotel: true }),
      ).toEqual({ amount: 9999, pct: 100, free: true });
    }
  });

  it('paid 0 dá 0', () => {
    for (const byHotel of [false, true]) {
      expect(
        refundFor({ policy: flex, paid: 0, checkIn, cancelledOn: on('2026-12-01'), byHotel })
          .amount,
      ).toBe(0);
    }
  });
});
