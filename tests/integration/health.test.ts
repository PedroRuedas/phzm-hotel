import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PrismaClient } from '@/generated/prisma/client';
import { createPrismaClient } from '@/server/db/client';
import { buildHealth } from '@/server/health';

import { appUrl } from '../setup/db';

const NOW = new Date('2026-12-01T12:00:00.000Z');
const minutesAgo = (minutes: number): Date => new Date(NOW.getTime() - minutes * 60_000);

describe('buildHealth', () => {
  let client: PrismaClient;

  beforeAll(() => {
    client = createPrismaClient(appUrl(), { max: 2 });
  });

  afterAll(async () => {
    await client.$disconnect();
  });

  beforeEach(async () => {
    await client.workerHeartbeat.deleteMany();
  });

  async function beat(at: Date): Promise<void> {
    await client.workerHeartbeat.create({ data: { id: 1, beatAt: at } });
  }

  it('db up and worker stale when no heartbeat', async () => {
    const result = await buildHealth({ now: () => NOW, client });
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ ok: true, db: 'up', worker: 'stale' });
  });

  it('worker up when heartbeat < 3 min', async () => {
    await beat(minutesAgo(2.9));
    const result = await buildHealth({ now: () => NOW, client });
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ ok: true, db: 'up', worker: 'up' });
  });

  it('worker stale when heartbeat >= 3 min', async () => {
    await beat(minutesAgo(3));
    const result = await buildHealth({ now: () => NOW, client });
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ ok: true, db: 'up', worker: 'stale' });
  });

  it('db down → 503', async () => {
    const unreachable = createPrismaClient('postgresql://nobody:nope@127.0.0.1:1/none');
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await buildHealth({ now: () => NOW, client: unreachable });
      expect(result.status).toBe(503);
      expect(result.body).toEqual({ ok: false, db: 'down', worker: 'stale' });
      // O motivo vai só para o log do servidor; a resposta pública não carrega texto de erro.
      expect(logged).toHaveBeenCalledTimes(1);
      expect(String(logged.mock.calls[0]?.[0])).toContain('[health] db check failed:');
      expect(JSON.stringify(result.body)).not.toMatch(/nobody|nope|127\.0\.0\.1|ECONN|error/i);
    } finally {
      logged.mockRestore();
      await unreachable.$disconnect();
    }
  });
});
