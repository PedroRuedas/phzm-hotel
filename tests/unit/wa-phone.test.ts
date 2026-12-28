import { describe, expect, it } from 'vitest';

import { normalizeWaId } from '@/modules/whatsapp/phone';

describe('normalizeWaId', () => {
  it('celular brasileiro com e sem o nono dígito chega à mesma forma', () => {
    expect(normalizeWaId('+5511987654321')).toBe('5511987654321');
    expect(normalizeWaId('551187654321')).toBe('5511987654321');
    expect(normalizeWaId('+5511987654321')).toBe(normalizeWaId('551187654321'));
  });

  it.each([
    ['551167654321', '5511967654321'],
    ['551177654321', '5511977654321'],
    ['554899123456', '5548999123456'],
  ])('celular de 12 dígitos %j (começa de 6 a 9) ganha o 9: %j', (input, expected) => {
    expect(normalizeWaId(input)).toBe(expected);
  });

  it('fixo brasileiro fica como está', () => {
    expect(normalizeWaId('+551133334444')).toBe('551133334444');
    expect(normalizeWaId('552134567890')).toBe('552134567890');
    expect(normalizeWaId('551153334444')).toBe('551153334444');
  });

  it('número estrangeiro: só dígitos', () => {
    expect(normalizeWaId('+14155550100')).toBe('14155550100');
    expect(normalizeWaId('+351 912 345 678')).toBe('351912345678');
  });

  it('tira pontuação e espaços', () => {
    expect(normalizeWaId(' +55 (11) 98765-4321 ')).toBe('5511987654321');
  });

  it.each(['', '   ', 'abc', '+', '1234567', '1234567890123456'])(
    '%j sem número válido → null',
    (input) => {
      expect(normalizeWaId(input)).toBeNull();
    },
  );
});
