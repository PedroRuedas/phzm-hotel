import { describe, expect, it } from 'vitest';

import { InvalidTenantIdError, withTenant } from '@/server/db/tenant';

describe('withTenant: validação do tenantId', () => {
  it.each([
    '',
    'abc',
    "x'; drop table tenant; --",
    '123e4567-e89b-12d3-a456-42661417400',
    'zzzzzzzz-e89b-12d3-a456-426614174000',
  ])('rejects invalid tenant id %j before touching the database', async (bad) => {
    let called = false;
    await expect(
      withTenant(bad, async () => {
        called = true;
      }),
    ).rejects.toBeInstanceOf(InvalidTenantIdError);
    expect(called).toBe(false);
  });
});
