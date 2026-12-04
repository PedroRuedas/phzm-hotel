import { describe, expect, it } from 'vitest';

import { definedOnly } from '@/lib/patch';

describe('definedOnly', () => {
  it('drops keys whose value is undefined and keeps null, 0, false and empty string', () => {
    const out = definedOnly({ a: undefined, b: null, c: 0, d: false, e: '', f: 'x' });
    expect(out).toEqual({ b: null, c: 0, d: false, e: '', f: 'x' });
    expect(Object.keys(out)).not.toContain('a');
  });

  it('does not mutate the input', () => {
    const input = { a: undefined, b: 1 };
    definedOnly(input);
    expect(Object.keys(input)).toEqual(['a', 'b']);
  });
});
