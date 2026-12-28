import { describe, expect, it } from 'vitest';

import { MAX_ATTEMPTS, nextAttemptDelayMs } from '@/modules/messages/retry';

describe('nextAttemptDelayMs', () => {
  it.each([
    [1, 60_000],
    [2, 300_000],
    [3, 900_000],
    [4, 3_600_000],
    [5, 21_600_000],
  ])('depois da tentativa %i espera %i ms', (attempts, delay) => {
    expect(nextAttemptDelayMs(attempts)).toBe(delay);
  });

  it('depois da sexta tentativa desiste (null)', () => {
    expect(nextAttemptDelayMs(6)).toBeNull();
    expect(nextAttemptDelayMs(7)).toBeNull();
    expect(MAX_ATTEMPTS).toBe(6);
  });

  it('zero ou negativo conta como a primeira tentativa', () => {
    expect(nextAttemptDelayMs(0)).toBe(60_000);
    expect(nextAttemptDelayMs(-1)).toBe(60_000);
  });
});
