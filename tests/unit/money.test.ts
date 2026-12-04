import { describe, expect, it } from 'vitest';

import {
  InvalidMoneyError,
  centsToInput,
  formatBRL,
  formatBRLCompact,
  parseBRL,
} from '@/lib/money';

describe('parseBRL', () => {
  it.each([
    ['1.234,56', 123456],
    ['250', 25000],
    ['250,5', 25050],
    ['250,50', 25050],
    ['R$ 250,00', 25000],
    ['R$250', 25000],
    ['  320,00  ', 32000],
    ['0,99', 99],
    ['0', 0],
    ['12.345.678,90', 1234567890],
    ['1234,56', 123456],
    ['R$ 1.000', 100000],
  ])('%j vira %d centavos', (input, cents) => {
    expect(parseBRL(input)).toBe(cents);
  });

  it.each([
    'abc',
    '',
    '   ',
    'R$',
    '-10',
    '-R$ 10,00',
    'R$ -10',
    '10,123',
    '1.23',
    '1.2345',
    '12.34,56',
    '1..234',
    '.234',
    '1.234.',
    '10,',
    ',50',
    '10.00',
    '1 000',
    '1e3',
    '25O',
    '99999999999999,00',
  ])('recusa %j', (input) => {
    expect(() => parseBRL(input)).toThrow(InvalidMoneyError);
  });

  it('a mensagem de erro é em pt-BR', () => {
    expect(() => parseBRL('abc')).toThrow(/valor/i);
  });

  it('não sofre deriva de ponto flutuante', () => {
    // 0,29 * 100 em float dá 28.999999999999996.
    expect(parseBRL('0,29')).toBe(29);
    expect(parseBRL('1.005,07')).toBe(100507);
  });
});

describe('formatBRL', () => {
  it('formata centavos em reais', () => {
    expect(formatBRL(32000)).toBe('R$ 320,00');
    expect(formatBRL(123456)).toBe('R$ 1.234,56');
    expect(formatBRL(5)).toBe('R$ 0,05');
    expect(formatBRL(0)).toBe('R$ 0,00');
    expect(formatBRL(-1500)).toBe('-R$ 15,00');
  });

  it('ida e volta com parseBRL', () => {
    for (const cents of [0, 1, 99, 100, 25050, 123456, 1234567890]) {
      expect(parseBRL(formatBRL(cents))).toBe(cents);
    }
  });
});

describe('centsToInput', () => {
  it('valor para preencher um campo, sem o símbolo', () => {
    expect(centsToInput(25000)).toBe('250,00');
    expect(centsToInput(123456)).toBe('1.234,56');
  });
});

describe('formatBRLCompact', () => {
  it('omite centavos zerados', () => {
    expect(formatBRLCompact(32000)).toBe('320');
    expect(formatBRLCompact(32050)).toBe('320,50');
    expect(formatBRLCompact(123400)).toBe('1.234');
  });
});
