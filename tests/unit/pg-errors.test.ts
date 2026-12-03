import { describe, expect, it } from 'vitest';

import { isExclusionViolation, isForeignKeyViolation } from '@/modules/reservations/pg-errors';

describe('isExclusionViolation', () => {
  it('pg driver error with code 23P01', () => {
    expect(isExclusionViolation({ code: '23P01', constraint: 'no_overlap' })).toBe(true);
  });

  it('Prisma P2010 (raw query) with meta.code', () => {
    expect(isExclusionViolation({ code: 'P2010', meta: { code: '23P01' } })).toBe(true);
  });

  it('Prisma P2039 from adapter-pg (shape observed with Prisma 7.10)', () => {
    expect(
      isExclusionViolation({
        code: 'P2039',
        meta: {
          modelName: 'Stay',
          driverAdapterError: {
            name: 'DriverAdapterError',
            cause: { originalCode: '23P01', kind: 'postgres', code: '23P01' },
          },
        },
      }),
    ).toBe(true);
  });

  it('adapter error with only originalCode, wrapped in cause', () => {
    expect(isExclusionViolation({ cause: { cause: { originalCode: '23P01' } } })).toBe(true);
  });

  it('other errors are not exclusion violations', () => {
    expect(isExclusionViolation({ code: '23505' })).toBe(false);
    expect(isExclusionViolation({ code: 'P2003', meta: { code: '23503' } })).toBe(false);
    expect(isExclusionViolation(new Error('23P01 in a message only'))).toBe(false);
    expect(isExclusionViolation(null)).toBe(false);
    expect(isExclusionViolation('23P01')).toBe(false);
  });

  it('isForeignKeyViolation: P2003, raw 23503 and nested adapter 23503; not 23P01', () => {
    expect(isForeignKeyViolation({ code: 'P2003', meta: { field_name: 'x' } })).toBe(true);
    expect(isForeignKeyViolation({ code: '23503' })).toBe(true);
    expect(
      isForeignKeyViolation({ meta: { driverAdapterError: { cause: { originalCode: '23503' } } } }),
    ).toBe(true);
    expect(isForeignKeyViolation({ code: '23P01' })).toBe(false);
    expect(isExclusionViolation({ code: 'P2003' })).toBe(false);
  });

  it('a cyclic cause chain does not loop forever', () => {
    const a: Record<string, unknown> = { code: 'X' };
    a.cause = a;
    expect(isExclusionViolation(a)).toBe(false);
  });
});
