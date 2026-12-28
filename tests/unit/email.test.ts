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

describe('Resend sender', () => {
  type Call = { url: string; headers: Headers; body: Record<string, unknown> };
  let calls: Call[];

  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('DATABASE_URL', 'postgresql://x');
    vi.stubEnv('DATABASE_URL_OWNER', 'postgresql://x');
    vi.stubEnv('BETTER_AUTH_SECRET', 'test-secret-test-secret-test-secret-0123456789');
    vi.stubEnv('BETTER_AUTH_URL', 'http://localhost:3000');
    vi.stubEnv('APP_URL', 'http://localhost:3000');
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('RESEND_API_KEY', 're_test_key');
    vi.stubEnv('RESEND_BASE_URL', 'https://resend.test');
    calls = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({
          url: String(url),
          headers: new Headers(init.headers),
          body: JSON.parse(String(init.body)) as Record<string, unknown>,
        });
        return new Response(JSON.stringify({ id: 'email-1' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  const message = { to: 'ana@example.com', subject: 'Oi', html: '<p>Oi</p>', text: 'Oi' };

  it('sends the idempotency key as the Idempotency-Key header', async () => {
    const { getEmailSender: fresh } = await import('@/server/email/email');
    await fresh().send({ ...message, idempotencyKey: 'msg-123' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://resend.test/emails');
    expect(calls[0]!.headers.get('Idempotency-Key')).toBe('msg-123');
    expect(calls[0]!.body).not.toHaveProperty('idempotencyKey');
    expect(calls[0]!.body).not.toHaveProperty('idempotency_key');
  });

  it('sends no Idempotency-Key header without a key', async () => {
    const { getEmailSender: fresh } = await import('@/server/email/email');
    await fresh().send(message);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers.has('Idempotency-Key')).toBe(false);
  });
});
