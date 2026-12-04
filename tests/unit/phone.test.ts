import { describe, expect, it } from 'vitest';

import { formatPhone, normalizeBrPhone } from '@/lib/phone';

describe('normalizeBrPhone', () => {
  it.each([
    ['(11) 98765-4321', '+5511987654321'],
    ['11 98765 4321', '+5511987654321'],
    ['11987654321', '+5511987654321'],
    ['(21) 3456-7890', '+552134567890'],
    ['+55 (11) 98765-4321', '+5511987654321'],
    ['55 11 98765-4321', '+5511987654321'],
    ['011 98765-4321', '+5511987654321'],
    ['  (48) 99123.4567 ', '+5548991234567'],
  ])('%j vira %j', (input, expected) => {
    expect(normalizeBrPhone(input)).toBe(expected);
  });

  it('número estrangeiro com + fica como está (só dígitos)', () => {
    expect(normalizeBrPhone('+351 912 345 678')).toBe('+351912345678');
    expect(normalizeBrPhone('+1 (312) 847-1928')).toBe('+13128471928');
  });

  it.each([
    '',
    '   ',
    '98765-4321', // sem DDD
    '(01) 98765-4321', // DDD inválido
    '(11) 8765-432', // curto
    '(11) 18765-4321', // celular sem o 9
    '(11) 98765-43210', // longo
    '+0 123 4567',
    '+12', // curto demais
    'abc',
    '11 9876a-4321',
  ])('recusa %j', (input) => {
    expect(normalizeBrPhone(input)).toBeNull();
  });
});

describe('formatPhone', () => {
  it('formata celular e fixo do Brasil', () => {
    expect(formatPhone('+5511987654321')).toBe('(11) 98765-4321');
    expect(formatPhone('+552134567890')).toBe('(21) 3456-7890');
  });

  it('outros países ficam em E.164', () => {
    expect(formatPhone('+351912345678')).toBe('+351912345678');
  });
});
