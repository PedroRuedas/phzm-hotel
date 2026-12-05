import { describe, expect, it } from 'vitest';

import {
  isLocalDatabaseUrl,
  PILOT_DEV_PASSWORD,
  resolvePilotPassword,
} from '@/modules/demo/pilot-password';

describe('isLocalDatabaseUrl', () => {
  it.each([
    'postgresql://postgres:postgres@localhost:54320/phzm',
    'postgres://u:p@127.0.0.1:5432/db',
    'postgres://u:p@[::1]:5432/db',
    'postgres://u:p@LOCALHOST/db',
  ])('local: %s', (url) => {
    expect(isLocalDatabaseUrl(url)).toBe(true);
  });

  it.each([
    'postgres://u:p@db.railway.internal:5432/db',
    'postgres://u:p@10.0.0.5/db',
    'postgres://u:p@localhost.evil.com/db',
    'postgres://u:p@127.0.0.2/db',
    'não é uma url',
    '',
    undefined,
  ])('não local: %s', (url) => {
    expect(isLocalDatabaseUrl(url)).toBe(false);
  });
});

describe('resolvePilotPassword', () => {
  const local = 'postgresql://postgres:postgres@localhost:54320/phzm';
  const remote = 'postgresql://postgres:x@db.example.com:5432/phzm';
  const base = { nodeEnv: 'development', force: false, envPassword: undefined };

  it('banco local sem senha: usa o padrão documentado', () => {
    expect(resolvePilotPassword({ ...base, databaseUrls: [local, local] })).toBe(
      PILOT_DEV_PASSWORD,
    );
  });

  it('senha do ambiente vence o padrão', () => {
    expect(
      resolvePilotPassword({ ...base, envPassword: '  outra-senha  ', databaseUrls: [local] }),
    ).toBe('outra-senha');
  });

  it('banco fora da máquina sem senha: recusa, mesmo fora de produção', () => {
    expect(() => resolvePilotPassword({ ...base, databaseUrls: [local, remote] })).toThrow(
      /SEED_PILOT_PASSWORD/,
    );
    expect(() =>
      resolvePilotPassword({ ...base, envPassword: '   ', databaseUrls: [remote] }),
    ).toThrow(/SEED_PILOT_PASSWORD/);
  });

  it('banco fora da máquina com senha: aceita', () => {
    expect(resolvePilotPassword({ ...base, envPassword: 's3nha', databaseUrls: [remote] })).toBe(
      's3nha',
    );
  });

  it('produção exige --force e senha, mesmo com banco local', () => {
    const prod = { ...base, nodeEnv: 'production', databaseUrls: [local] };
    expect(() => resolvePilotPassword({ ...prod, envPassword: 's3nha' })).toThrow(/--force/);
    expect(() => resolvePilotPassword({ ...prod, force: true })).toThrow(/SEED_PILOT_PASSWORD/);
    expect(resolvePilotPassword({ ...prod, force: true, envPassword: 's3nha' })).toBe('s3nha');
  });
});
