import { describe, expect, it } from 'vitest';

import {
  isValidCnpj,
  isValidCpf,
  maskCpf,
  normalizeCpf,
  parseTaxDocument,
} from '@/modules/payments/cpf';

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

describe('isValidCnpj e parseTaxDocument', () => {
  it('aceita um CNPJ válido, com ou sem máscara', () => {
    expect(isValidCnpj('11.222.333/0001-81')).toBe(true);
    expect(isValidCnpj('11222333000181')).toBe(true);
  });

  it('recusa dígito errado, repetição, tamanho e letras', () => {
    expect(isValidCnpj('11.222.333/0001-80')).toBe(false);
    expect(isValidCnpj('11.222.333/0001-91')).toBe(false);
    expect(isValidCnpj('11111111111111')).toBe(false);
    expect(isValidCnpj('1122233300018')).toBe(false);
    expect(isValidCnpj('11a22333000181')).toBe(false);
  });

  it('detecta CPF e CNPJ pelo número de dígitos', () => {
    expect(parseTaxDocument('529.982.247-25')).toEqual({ type: 'CPF', digits: '52998224725' });
    expect(parseTaxDocument('11.222.333/0001-81')).toEqual({
      type: 'CNPJ',
      digits: '11222333000181',
    });
    expect(parseTaxDocument('529.982.247-24')).toBeNull();
    expect(parseTaxDocument('123')).toBeNull();
  });
});
