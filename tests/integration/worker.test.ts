import pg from 'pg';
import type { PgBoss } from 'pg-boss';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createBoss, QUEUES, registerJobs } from '@/worker/boss';

import { ownerUrl } from '../setup/db';

const BEAT = new Date('2026-12-01T12:00:00.000Z');
const FAST = { pollingIntervalSeconds: 0.5 };

async function readBeat(client: pg.Client): Promise<Date | null> {
  const { rows } = await client.query<{ beat_at: Date }>(
    'SELECT beat_at FROM worker_heartbeat WHERE id = 1',
  );
  return rows[0]?.beat_at ?? null;
}

async function waitFor<T>(read: () => Promise<T | null>, timeoutMs: number): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== null || Date.now() > deadline) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

describe('worker (pg-boss)', () => {
  let boss: PgBoss;
  let owner: pg.Client;
  let stopped: boolean;

  beforeEach(async () => {
    stopped = false;
    owner = new pg.Client(ownerUrl());
    await owner.connect();
    boss = createBoss(ownerUrl());
    // Erros do pg-boss só importam quando o teste os afirma; sem listener o
    // EventEmitter lançaria e poluiria a saída.
    boss.on('error', () => {});
    await boss.start();
  });

  afterEach(async () => {
    if (!stopped) await boss.stop({ graceful: false });
    await owner.end();
  });

  it('heartbeat job runs and updates worker_heartbeat', async () => {
    await owner.query('DELETE FROM worker_heartbeat');
    await registerJobs(boss, { now: () => BEAT }, FAST);

    await boss.send(QUEUES.heartbeat);

    const beatAt = await waitFor(() => readBeat(owner), 10_000);
    expect(beatAt).not.toBeNull();
    expect(beatAt?.toISOString()).toBe(BEAT.toISOString());
  });

  it('registerJobs schedules heartbeat every minute', async () => {
    await registerJobs(boss, { now: () => BEAT });

    const schedules = await boss.getSchedules(QUEUES.heartbeat);
    expect(schedules.map((s) => s.cron)).toEqual(['* * * * *']);
  });

  it('stop() resolves cleanly', async () => {
    await registerJobs(boss, { now: () => BEAT }, FAST);
    stopped = true;
    await expect(boss.stop({ graceful: true, timeout: 5000 })).resolves.toBeUndefined();
  });
});
