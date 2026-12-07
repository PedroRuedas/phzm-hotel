import { describe, expect, it } from 'vitest';

import { depositFor } from '@/modules/settings/deposit';

describe('depositFor', () => {
  it.each([
    {
      name: 'PCT 30 arredonda o sinal para cima',
      total: 10001,
      type: 'PCT',
      value: 30,
      want: 3001,
    },
    { name: 'PCT 30 exato', total: 10000, type: 'PCT', value: 30, want: 3000 },
    { name: 'PCT 100 é o total', total: 12345, type: 'PCT', value: 100, want: 12345 },
    { name: 'PCT 0 não cobra sinal', total: 10000, type: 'PCT', value: 0, want: 0 },
    { name: 'FIXED menor que o total', total: 10000, type: 'FIXED', value: 4000, want: 4000 },
    {
      name: 'FIXED maior que o total dá o total',
      total: 10000,
      type: 'FIXED',
      value: 50000,
      want: 10000,
    },
    { name: 'FULL dá o total', total: 8765, type: 'FULL', value: 0, want: 8765 },
    { name: 'total 0 dá 0 (PCT)', total: 0, type: 'PCT', value: 30, want: 0 },
    { name: 'total 0 dá 0 (FIXED)', total: 0, type: 'FIXED', value: 5000, want: 0 },
    { name: 'total 0 dá 0 (FULL)', total: 0, type: 'FULL', value: 0, want: 0 },
  ] as const)('$name', ({ total, type, value, want }) => {
    expect(depositFor(total, { type, value })).toBe(want);
  });

  it('nunca passa do total, mesmo com PCT acima de 100', () => {
    expect(depositFor(1000, { type: 'PCT', value: 150 })).toBe(1000);
  });
});
