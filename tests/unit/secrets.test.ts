import { randomBytes } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  SecretError,
  deriveKey,
  lookupHash,
  openBound,
  openBytes,
  openSecret,
  sealBound,
  sealBytes,
  sealSecret,
} from '@/server/security/secrets';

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

describe('deriveKey', () => {
  it('chaves de 32 bytes, estáveis e diferentes por finalidade', () => {
    expect(deriveKey('sensitive')).toHaveLength(32);
    expect(deriveKey('sensitive').equals(deriveKey('sensitive'))).toBe(true);
    expect(deriveKey('sensitive').equals(deriveKey('messages'))).toBe(false);
  });

  it('sem chave mestra, recusa', () => {
    vi.stubEnv('PAYMENTS_ENCRYPTION_KEY', '');
    expect(() => deriveKey('documents')).toThrow(SecretError);
  });
});

describe('sealBound / openBound', () => {
  it('ida e volta devolve o texto, com prefixo v1.', () => {
    const sealed = sealBound('x', 'sensitive', 't:g1');
    expect(sealed.startsWith('v1.')).toBe(true);
    expect(openBound(sealed, 'sensitive', 't:g1')).toBe('x');
  });

  it('outro AAD (selo copiado para outra linha) vira SecretError', () => {
    expect(() => openBound(sealBound('x', 'sensitive', 't:g1'), 'sensitive', 't:g2')).toThrow(
      SecretError,
    );
  });

  it('outra finalidade vira SecretError', () => {
    expect(() => openBound(sealBound('x', 'sensitive', 't:g1'), 'messages', 't:g1')).toThrow(
      SecretError,
    );
  });

  it('sem prefixo de versão ou lixo vira SecretError', () => {
    const sealed = sealBound('x', 'sensitive', 't:g1');
    expect(() => openBound(sealed.slice(3), 'sensitive', 't:g1')).toThrow(SecretError);
    expect(() => openBound('v1.', 'sensitive', 't:g1')).toThrow(SecretError);
    expect(() => openBound(sealSecret('x'), 'sensitive', 't:g1')).toThrow(SecretError);
  });

  it('dois selos do mesmo texto diferem (IV aleatório)', () => {
    expect(sealBound('igual', 'credentials', 'a')).not.toBe(sealBound('igual', 'credentials', 'a'));
  });
});

describe('sealBytes / openBytes', () => {
  it('ida e volta de 1 MB, com o byte de versão 0x01 na frente', () => {
    const b = new Uint8Array(randomBytes(1024 * 1024));
    const sealed = sealBytes(b, 't:d');
    expect(sealed[0]).toBe(0x01);
    expect(Buffer.from(openBytes(sealed, 't:d')).equals(Buffer.from(b))).toBe(true);
  });

  it('outro AAD, byte alterado ou versão desconhecida vira SecretError', () => {
    const sealed = sealBytes(new Uint8Array([1, 2, 3]), 't:d1');
    expect(() => openBytes(sealed, 't:d2')).toThrow(SecretError);
    const changed = Uint8Array.from(sealed);
    changed[changed.length - 1] = (changed.at(-1) ?? 0) ^ 0x01;
    expect(() => openBytes(changed, 't:d1')).toThrow(SecretError);
    const version = Uint8Array.from(sealed);
    version[0] = 0x02;
    expect(() => openBytes(version, 't:d1')).toThrow(SecretError);
    expect(() => openBytes(new Uint8Array([0x01, 0, 0]), 't:d1')).toThrow(SecretError);
  });
});

describe('lookupHash', () => {
  it('estável para o mesmo valor e diferente para outro', () => {
    expect(lookupHash('12345678909')).toBe(lookupHash('12345678909'));
    expect(lookupHash('12345678909')).not.toBe(lookupHash('12345678900'));
    expect(lookupHash('12345678909')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('muda com a chave mestra', () => {
    const before = lookupHash('12345678909');
    vi.stubEnv('PAYMENTS_ENCRYPTION_KEY', randomBytes(32).toString('base64'));
    expect(lookupHash('12345678909')).not.toBe(before);
  });
});
