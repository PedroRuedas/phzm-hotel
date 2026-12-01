import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getEmailSender } from '@/server/email/email';

describe('getEmailSender', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('DATABASE_URL', 'postgresql://x');
    vi.stubEnv('DATABASE_URL_OWNER', 'postgresql://x');
    vi.stubEnv('BETTER_AUTH_SECRET', 'test-secret-test-secret-test-secret-0123456789');
    vi.stubEnv('BETTER_AUTH_URL', 'http://localhost:3000');
    vi.stubEnv('APP_URL', 'http://localhost:3000');
    vi.stubEnv('RESEND_API_KEY', undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('throws in production without RESEND_API_KEY instead of using the console', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const { getEmailSender: fresh } = await import('@/server/email/email');
    expect(() => fresh()).toThrow(/RESEND_API_KEY/);
  });

  it('uses the console sender outside production without a key', () => {
    vi.stubEnv('NODE_ENV', 'test');
    expect(typeof getEmailSender().send).toBe('function');
  });
});
