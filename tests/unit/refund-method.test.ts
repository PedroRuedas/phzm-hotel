import { describe, expect, it } from 'vitest';

import { nothingOwed, owedFor } from '@/app/(app)/[tenantSlug]/mapa/labels';
import {
  refundBasisLabel,
  refundMethodOptions,
} from '@/app/(app)/[tenantSlug]/reservas/_lib/labels';
import { cancelledMessage } from '@/app/(app)/[tenantSlug]/reservas/_lib/messages';
import { refundMethodFor } from '@/modules/reservations/payment-methods';

const at = (iso: string) => new Date(iso);

describe('refundMethodFor', () => {
  it('é a forma do maior pagamento aprovado; estorno e não aprovado não contam', () => {
    expect(
      refundMethodFor([
        {
          kind: 'DEPOSIT',
          method: 'PIX_MANUAL',
          status: 'APPROVED',
          amount: 1000,
          createdAt: at('2030-01-01'),
        },
        {
          kind: 'BALANCE',
          method: 'CASH',
          status: 'APPROVED',
          amount: 2000,
          createdAt: at('2030-01-02'),
        },
        {
          kind: 'REFUND',
          method: 'TRANSFER',
          status: 'APPROVED',
          amount: 9000,
          createdAt: at('2030-01-03'),
        },
        {
          kind: 'BALANCE',
          method: 'CARD_DESK',
          status: 'PENDING',
          amount: 9000,
          createdAt: at('2030-01-03'),
        },
      ]),
    ).toBe('CASH');
  });

  it('no empate, prefere o mais antigo entre os métodos elegíveis', () => {
    const payments = [
      {
        kind: 'BALANCE',
        method: 'CASH',
        status: 'APPROVED',
        amount: 1000,
        createdAt: at('2030-01-02'),
      },
      {
        kind: 'DEPOSIT',
        method: 'PIX_MP',
        status: 'APPROVED',
        amount: 1000,
        createdAt: at('2030-01-01'),
      },
    ] as const;
    expect(refundMethodFor(payments, 1000, 1000)).toBe('PIX_MP');
    expect(refundMethodFor(payments, 1000, 999)).toBe('CASH');
    expect(refundMethodFor([])).toBe('PIX_MANUAL');
  });

  it('oferece PIX_MP se cobrir o valor, inclusive quando o padrão é manual', () => {
    const payments = [
      {
        kind: 'BALANCE',
        method: 'CASH',
        status: 'APPROVED',
        amount: 2000,
        createdAt: at('2030-01-01'),
      },
      {
        kind: 'DEPOSIT',
        method: 'PIX_MP',
        status: 'APPROVED',
        amount: 1000,
        createdAt: at('2030-01-02'),
      },
    ] as const;
    expect(refundMethodFor(payments, 1000, 1000)).toBe('CASH');
    expect(refundMethodOptions(1000, 1000).map((option) => option.value)).toContain('PIX_MP');
    expect(refundMethodOptions(1001, 1000).map((option) => option.value)).not.toContain('PIX_MP');
  });
});

describe('cancelledMessage', () => {
  it('diz o que aconteceu com o dinheiro', () => {
    expect(cancelledMessage({ refundAmount: 0, refund: 'none' })).toBe('Reserva cancelada.');
    expect(cancelledMessage({ refundAmount: 150000, refund: 'recorded' })).toMatch(
      /Estorno de R\$\s1\.500,00 registrado/,
    );
    expect(cancelledMessage({ refundAmount: 1500, refund: 'requested' })).toMatch(
      /R\$\s15,00 foi pedido e aguarda a aprovação/,
    );
  });
});

describe('owedFor', () => {
  it('cancelada ou expirada não deve nada, mesmo com total − pago positivo', () => {
    expect(owedFor('CANCELLED', 50000)).toBe(0);
    expect(owedFor('EXPIRED', 35000)).toBe(0);
    expect(nothingOwed('CANCELLED')).toBe(true);
    expect(nothingOwed('CHECKED_OUT')).toBe(false);
  });

  it('nas outras, o saldo positivo; crédito (negativo) vira 0', () => {
    expect(owedFor('CONFIRMED', 35000)).toBe(35000);
    expect(owedFor('PENDING', 50000)).toBe(50000);
    expect(owedFor('NO_SHOW', 20000)).toBe(20000);
    expect(owedFor('CHECKED_OUT', -1000)).toBe(0);
  });
});

describe('refundBasisLabel', () => {
  it('diz se foi o hotel ou a política, com o percentual', () => {
    expect(refundBasisLabel({ byHotel: true, pct: 100 })).toBe('Cancelado pelo hotel (100%)');
    expect(refundBasisLabel({ byHotel: false, pct: 50 })).toBe('Pela política (50%)');
    expect(refundBasisLabel({ byHotel: false, pct: null })).toBe('Pela política');
  });
});
