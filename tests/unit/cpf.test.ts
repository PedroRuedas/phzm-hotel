import { describe, expect, it } from 'vitest';

import { isValidCpf, maskCpf, normalizeCpf } from '@/modules/payments/cpf';

describe('isValidCpf', () => {
  it('aceita um CPF válido, com ou sem máscara', () => {
    expect(isValidCpf('529.982.247-25')).toBe(true);
    expect(isValidCpf('52998224725')).toBe(true);
  });

  it('recusa sequências repetidas', () => {
    expect(isValidCpf('111.111.111-11')).toBe(false);
    expect(isValidCpf('00000000000')).toBe(false);
  });

  it('recusa dígito verificador errado (cada um dos dois)', () => {
    expect(isValidCpf('529.982.247-24')).toBe(false);
    expect(isValidCpf('529.982.247-35')).toBe(false);
  });

  it('recusa tamanho errado e letras', () => {
    expect(isValidCpf('529.982.247-2')).toBe(false);
    expect(isValidCpf('529.982.247-255')).toBe(false);
    expect(isValidCpf('abcdefghijk')).toBe(false);
    expect(isValidCpf('')).toBe(false);
  });
});

describe('normalizeCpf', () => {
  it('devolve só os 11 dígitos', () => {
    expect(normalizeCpf(' 529.982.247-25 ')).toBe('52998224725');
  });
});

describe('maskCpf', () => {
  it('mostra só o miolo', () => {
    expect(maskCpf('52998224725')).toBe('***.982.247-**');
  });
});
