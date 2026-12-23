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

describe('console sender e EMAIL_CONSOLE', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('DATABASE_URL', 'postgresql://x');
    vi.stubEnv('DATABASE_URL_OWNER', 'postgresql://x');
    vi.stubEnv('BETTER_AUTH_SECRET', 'test-secret-test-secret-test-secret-0123456789');
    vi.stubEnv('BETTER_AUTH_URL', 'http://localhost:3000');
    vi.stubEnv('APP_URL', 'http://localhost:3000');
    vi.stubEnv('RESEND_API_KEY', undefined);
    vi.stubEnv('EMAIL_CONSOLE', undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('loga só o domínio do destinatário e o assunto, nunca o endereço', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { getEmailSender: fresh } = await import('@/server/email/email');
    await fresh().send({
      to: 'ana@exemplo.com.br',
      subject: 'Olá',
      html: '<p>Olá</p>',
      text: 'Olá',
    });
    const output = [...info.mock.calls, ...log.mock.calls].flat().map(String).join('\n');
    expect(output).toContain('dominio=exemplo.com.br');
    expect(output).toContain('assunto="Olá"');
    expect(output).not.toContain('ana@');
  });

  it('em produção, EMAIL_CONSOLE=1 com APP_URL local usa o console', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('EMAIL_CONSOLE', '1');
    vi.stubEnv('APP_URL', 'http://localhost:3100');
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const mod = await import('@/server/email/email');
    const sender = mod.getEmailSender();
    await sender.send({ to: 'a@b.com', subject: 's', html: 'h', text: 't' });
    expect(mod.sentEmails).toHaveLength(1);
  });

  it('em produção, EMAIL_CONSOLE=1 com APP_URL público lança', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('EMAIL_CONSOLE', '1');
    vi.stubEnv('APP_URL', 'https://phzm.com.br');
    const { getEmailSender: fresh } = await import('@/server/email/email');
    expect(() => fresh()).toThrow(/RESEND_API_KEY/);
  });
});

describe('Resend sender', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('DATABASE_URL', 'postgresql://x');
    vi.stubEnv('BETTER_AUTH_SECRET', 'test-secret-test-secret-test-secret-0123456789');
    vi.stubEnv('BETTER_AUTH_URL', 'http://localhost:3000');
    vi.stubEnv('APP_URL', 'http://localhost:3000');
    vi.stubEnv('RESEND_API_KEY', 're_test');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.doUnmock('resend');
  });

  it('passa replyTo e idempotencyKey ao Resend', async () => {
    const send = vi.fn().mockResolvedValue({ data: { id: 'x' }, error: null });
    vi.doMock('resend', () => ({
      Resend: class {
        emails = { send };
      },
    }));
    const { getEmailSender: fresh } = await import('@/server/email/email');
    await fresh().send({
      to: 'a@b.com',
      subject: 's',
      html: 'h',
      text: 't',
      replyTo: 'suporte@phzm.com.br',
      idempotencyKey: 'notif-1',
    });
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'a@b.com', replyTo: 'suporte@phzm.com.br' }),
      { idempotencyKey: 'notif-1' },
    );
  });

  it('sem idempotencyKey não manda segundo argumento nem replyTo', async () => {
    const send = vi.fn().mockResolvedValue({ data: { id: 'x' }, error: null });
    vi.doMock('resend', () => ({
      Resend: class {
        emails = { send };
      },
    }));
    const { getEmailSender: fresh } = await import('@/server/email/email');
    await fresh().send({ to: 'a@b.com', subject: 's', html: 'h', text: 't' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]).toHaveLength(1);
    expect(send.mock.calls[0]![0]).not.toHaveProperty('replyTo');
  });
});

describe('escapeHtml', () => {
  it('escapa &, <, >, aspas duplas e simples', async () => {
    const { escapeHtml } = await import('@/server/email/escape');
    expect(escapeHtml('<b>"&\'')).toBe('&lt;b&gt;&quot;&amp;&#39;');
  });
});
