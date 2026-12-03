import { describe, expect, it } from 'vitest';

import { RESERVATION_CODE_ALPHABET, generateReservationCode } from '@/modules/reservations/code';

describe('generateReservationCode', () => {
  it('alphabet has no ambiguous characters (0, O, 1, I, L)', () => {
    expect(RESERVATION_CODE_ALPHABET).toBe('ABCDEFGHJKMNPQRSTUVWXYZ23456789');
  });

  it('1000 generations use only the alphabet, length 6', () => {
    const allowed = new RegExp(`^[${RESERVATION_CODE_ALPHABET}]{6}$`);
    const seen = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      const code = generateReservationCode();
      expect(code).toMatch(allowed);
      seen.add(code);
    }
    // 31^6 ≈ 887 mi combinações: 1000 sorteios praticamente nunca repetem.
    expect(seen.size).toBeGreaterThan(990);
  });

  it('injected random source maps to the alphabet ends, never out of range', () => {
    expect(generateReservationCode(() => 0)).toBe('AAAAAA');
    expect(generateReservationCode(() => 0.999999999)).toBe('999999');
    // Fonte defeituosa (devolve 1): ainda fica dentro do alfabeto.
    expect(generateReservationCode(() => 1)).toBe('999999');
  });
});
