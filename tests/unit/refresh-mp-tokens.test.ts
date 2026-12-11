import { afterEach, describe, expect, it, vi } from 'vitest';

import type { OwnerQuery } from '@/server/db/owner';
import { runRefreshMpTokens } from '@/worker/jobs/refresh-mp-tokens';

afterEach(() => {
  vi.unstubAllEnvs();
});

/** Falha se o job chegar a descobrir hotéis. */
const untouched: OwnerQuery = {
  async query() {
    throw new Error('não deveria consultar o banco');
  },
};

describe('runRefreshMpTokens', () => {
  it('MP_FAKE=1 em produção num endereço público (configuração errada) não faz nada nem lança', async () => {
    vi.stubEnv('MP_CLIENT_ID', '');
    vi.stubEnv('MP_FAKE', '1');
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('APP_URL', 'https://reservas.phzm.com.br');
    await expect(runRefreshMpTokens({ now: () => new Date() }, untouched)).resolves.toEqual({
      refreshed: 0,
      failed: 0,
    });
  });

  it('sem app OAuth e sem MP falso, não faz nada', async () => {
    vi.stubEnv('MP_CLIENT_ID', '');
    vi.stubEnv('MP_FAKE', '');
    await expect(runRefreshMpTokens({ now: () => new Date() }, untouched)).resolves.toEqual({
      refreshed: 0,
      failed: 0,
    });
  });

  it('com o MP falso do processo (fora de produção), descobre os hotéis', async () => {
    vi.stubEnv('MP_CLIENT_ID', '');
    vi.stubEnv('MP_FAKE', '1');
    vi.stubEnv('NODE_ENV', 'test');
    const seen: string[] = [];
    const ownerDb: OwnerQuery = {
      async query<R extends Record<string, unknown>>(text: string) {
        seen.push(text);
        return { rows: [] as R[] };
      },
    };
    await expect(runRefreshMpTokens({ now: () => new Date() }, ownerDb)).resolves.toEqual({
      refreshed: 0,
      failed: 0,
    });
    expect(seen).toHaveLength(1);
  });
});
