import { describe, expect, it } from 'vitest';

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

  it('no empate, a do mais antigo; sem pagamento, null', () => {
    expect(
      refundMethodFor([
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
      ]),
    ).toBe('PIX_MP');
    expect(refundMethodFor([])).toBeNull();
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
