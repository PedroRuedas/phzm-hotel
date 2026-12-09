import { randomBytes } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SecretError, openSecret, sealSecret } from '@/server/security/secrets';

const KEY = randomBytes(32).toString('base64');

beforeEach(() => {
  vi.stubEnv('PAYMENTS_ENCRYPTION_KEY', KEY);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('sealSecret / openSecret', () => {
  it('devolve o texto original (ida e volta)', () => {
    expect(openSecret(sealSecret('APP_USR-token-123'))).toBe('APP_USR-token-123');
  });

  it('dois selos do mesmo texto diferem (IV aleatório)', () => {
    expect(sealSecret('igual')).not.toBe(sealSecret('igual'));
  });

  it('o formato é base64 de iv(12)|tag(16)|texto cifrado', () => {
    const raw = Buffer.from(sealSecret('abc'), 'base64');
    expect(raw.length).toBe(12 + 16 + 3);
  });

  it('um byte alterado vira SecretError', () => {
    const raw = Buffer.from(sealSecret('segredo'), 'base64');
    raw[raw.length - 1] = (raw.at(-1) ?? 0) ^ 0x01;
    expect(() => openSecret(raw.toString('base64'))).toThrow(SecretError);
  });

  it('entrada curta ou lixo vira SecretError', () => {
    expect(() => openSecret('')).toThrow(SecretError);
    expect(() => openSecret('curto')).toThrow(SecretError);
  });

  it('outra chave vira SecretError', () => {
    const sealed = sealSecret('segredo');
    vi.stubEnv('PAYMENTS_ENCRYPTION_KEY', randomBytes(32).toString('base64'));
    expect(() => openSecret(sealed)).toThrow(SecretError);
  });

  it('sem chave ou com chave de tamanho errado, recusa', () => {
    vi.stubEnv('PAYMENTS_ENCRYPTION_KEY', '');
    expect(() => sealSecret('x')).toThrow(SecretError);
    vi.stubEnv('PAYMENTS_ENCRYPTION_KEY', randomBytes(16).toString('base64'));
    expect(() => sealSecret('x')).toThrow(SecretError);
  });

  it('a mensagem de erro não revela o texto nem a chave', () => {
    const raw = Buffer.from(sealSecret('segredo-xyz'), 'base64');
    raw[20] = (raw[20] ?? 0) ^ 0xff;
    let message = '';
    try {
      openSecret(raw.toString('base64'));
    } catch (err) {
      message = String(err);
    }
    expect(message).toContain('SecretError');
    expect(message).not.toContain('segredo-xyz');
    expect(message).not.toContain(KEY);
  });
});
