import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import LandingPage from '@/app/(public)/page';
import { ROOM_TOLERANCE } from '@/modules/billing/plans';
import { formatBRL, priceLabel } from '@/modules/billing/price-format';

describe('preços da landing', () => {
  it('formata reais inteiros sem centavos e com ponto de milhar', () => {
    expect(formatBRL(9900)).toBe('R$ 99');
    expect(formatBRL(199000)).toBe('R$ 1.990');
  });

  it('mantém os centavos quando existem', () => {
    expect(formatBRL(9950)).toBe('R$ 99,50');
  });

  it('mostra o valor mensal e o anual de cada plano', () => {
    expect(priceLabel('ESSENCIAL', 'MONTHLY')).toBe('R$ 99/mês');
    expect(priceLabel('POUSADA', 'MONTHLY')).toBe('R$ 199/mês');
    expect(priceLabel('POUSADA', 'YEARLY')).toBe('R$ 1.990/ano');
    expect(priceLabel('HOTEL', 'YEARLY')).toBe('R$ 3.490/ano');
  });
});

it('informa a folga de quartos ativos na FAQ', () => {
  const html = renderToStaticMarkup(createElement(LandingPage));
  expect(html).toContain('Quantos quartos posso ter?');
  expect(html).toContain(`mais ${ROOM_TOLERANCE} quartos ativos além do limite`);
});
