import { describe, expect, it } from 'vitest';

import { balanceOf, extrasOf, paidOf, toBalance } from '@/modules/reservations/balance';

const at = new Date('2030-01-10T12:00:00Z');

describe('regra única de saldo', () => {
  it('saldo = total + extras − pago', () => {
    expect(toBalance(50000, 5400, 20000)).toEqual({
      total: 50000,
      extras: 5400,
      paid: 20000,
      balance: 35400,
    });
  });

  it('item estornado sai dos extras', () => {
    expect(
      extrasOf([
        { amount: 2400, voidedAt: null },
        { amount: 3000, voidedAt: at },
      ]),
    ).toBe(2400);
  });

  it('só pagamento aprovado conta; estorno (REFUND) subtrai', () => {
    expect(
      paidOf([
        { kind: 'DEPOSIT', status: 'APPROVED', amount: 20000 },
        { kind: 'BALANCE', status: 'PENDING', amount: 9999 },
        { kind: 'BALANCE', status: 'REJECTED', amount: 7777 },
        { kind: 'REFUND', status: 'APPROVED', amount: 5000 },
        { kind: 'REFUND', status: 'REJECTED', amount: 1000 },
      ]),
    ).toBe(15000);
  });

  it('junta tudo: estorno de pagamento e consumo estornado', () => {
    expect(
      balanceOf({
        total: 50000,
        items: [
          { amount: 2400, voidedAt: null },
          { amount: 3000, voidedAt: at },
        ],
        payments: [
          { kind: 'DEPOSIT', status: 'APPROVED', amount: 30000 },
          { kind: 'REFUND', status: 'APPROVED', amount: 5000 },
        ],
      }),
    ).toEqual({ total: 50000, extras: 2400, paid: 25000, balance: 27400 });
  });

  it('pago acima de total + extras deixa saldo negativo (crédito do hóspede)', () => {
    expect(toBalance(10000, 1000, 12000).balance).toBe(-1000);
  });
});
