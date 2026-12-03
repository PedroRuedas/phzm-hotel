import { describe, expect, it } from 'vitest';

import {
  isDeadlock,
  isExclusionViolation,
  isForeignKeyViolation,
  isUniqueViolationOn,
} from '@/modules/reservations/pg-errors';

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

  it('isDeadlock: 40P01 raw, in meta.code and nested in the adapter error; not 23P01', () => {
    expect(isDeadlock({ code: '40P01' })).toBe(true);
    expect(isDeadlock({ code: 'P2010', meta: { code: '40P01' } })).toBe(true);
    expect(isDeadlock({ meta: { driverAdapterError: { cause: { originalCode: '40P01' } } } })).toBe(
      true,
    );
    expect(isDeadlock({ code: '23P01' })).toBe(false);
    expect(isDeadlock(new Error('40P01'))).toBe(false);
  });

  it('isUniqueViolationOn: P2002 on the given index only', () => {
    const target = { index: 'reservation_tenant_id_code_key', fields: ['tenant_id', 'code'] };
    const adapter = (constraint: unknown) => ({
      code: 'P2002',
      meta: {
        modelName: 'Reservation',
        driverAdapterError: {
          name: 'DriverAdapterError',
          cause: {
            originalCode: '23505',
            kind: 'UniqueConstraintViolation',
            constraint,
            table: 'reservation',
          },
        },
      },
    });
    // Forma observada com adapter-pg (Prisma 7.10).
    expect(isUniqueViolationOn(adapter({ index: 'reservation_tenant_id_code_key' }), target)).toBe(
      true,
    );
    expect(isUniqueViolationOn(adapter({ index: 'reservation_tenant_id_id_key' }), target)).toBe(
      false,
    );
    expect(isUniqueViolationOn(adapter({ fields: ['tenant_id', 'code'] }), target)).toBe(true);
    // Motor clássico: meta.target com os campos, em camelCase ou snake_case.
    expect(
      isUniqueViolationOn({ code: 'P2002', meta: { target: ['tenantId', 'code'] } }, target),
    ).toBe(true);
    expect(
      isUniqueViolationOn({ code: 'P2002', meta: { target: ['tenant_id', 'id'] } }, target),
    ).toBe(false);
    // Sem identificação, ou outro código: não é.
    expect(isUniqueViolationOn({ code: 'P2002' }, target)).toBe(false);
    expect(isUniqueViolationOn(adapter({}), target)).toBe(false);
    expect(
      isUniqueViolationOn({ code: 'P2003', meta: { target: ['tenant_id', 'code'] } }, target),
    ).toBe(false);
  });

  it('a cyclic cause chain does not loop forever', () => {
    const a: Record<string, unknown> = { code: 'X' };
    a.cause = a;
    expect(isExclusionViolation(a)).toBe(false);
  });
});
