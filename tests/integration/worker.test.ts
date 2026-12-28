import pg from 'pg';
import type { PgBoss } from 'pg-boss';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createBoss, QUEUES, registerJobs } from '@/worker/boss';
import { runPurgeRateLimit } from '@/worker/jobs/purge-rate-limit';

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

  it('purge-rate-limit deletes hits older than 24h', async () => {
    const now = new Date('2026-12-02T12:00:00.000Z');
    await owner.query('DELETE FROM rate_limit_hit');
    await owner.query(
      `INSERT INTO rate_limit_hit (key, hit_at) VALUES ('purge-old', $1), ('purge-recent', $2)`,
      [new Date(now.getTime() - 25 * 3_600_000), new Date(now.getTime() - 3_600_000)],
    );

    await runPurgeRateLimit({ now: () => now });

    const { rows } = await owner.query<{ key: string }>('SELECT key FROM rate_limit_hit');
    expect(rows).toEqual([{ key: 'purge-recent' }]);
  });

  it('registerJobs schedules purge-rate-limit hourly', async () => {
    await registerJobs(boss, { now: () => BEAT });

    const schedules = await boss.getSchedules(QUEUES.purgeRateLimit);
    expect(schedules.map((s) => s.cron)).toEqual(['0 * * * *']);
  });

  it('registerJobs schedules payments.refresh-tokens daily at 04:00', async () => {
    await registerJobs(boss, { now: () => BEAT });

    const schedules = await boss.getSchedules(QUEUES.refreshMpTokens);
    expect(QUEUES.refreshMpTokens).toBe('payments.refresh-tokens');
    expect(schedules.map((s) => s.cron)).toEqual(['0 4 * * *']);
  });

  it('registerJobs schedules ical.sync every 15 minutes', async () => {
    await registerJobs(boss, { now: () => BEAT });

    const schedules = await boss.getSchedules(QUEUES.icalSync);
    expect(QUEUES.icalSync).toBe('ical.sync');
    expect(schedules.map((s) => s.cron)).toEqual(['*/15 * * * *']);
  });

  it('registerJobs schedules billing.tick daily at 03:15', async () => {
    await registerJobs(boss, { now: () => BEAT });

    const schedules = await boss.getSchedules(QUEUES.billingTick);
    expect(QUEUES.billingTick).toBe('billing.tick');
    expect(schedules.map((s) => s.cron)).toEqual(['15 3 * * *']);
  });

  it('registerJobs schedules documents.purge every 15 minutes', async () => {
    await registerJobs(boss, { now: () => BEAT });

    const schedules = await boss.getSchedules(QUEUES.documentsPurge);
    expect(QUEUES.documentsPurge).toBe('documents.purge');
    expect(schedules.map((s) => s.cron)).toEqual(['*/15 * * * *']);
  });

  it('registerJobs schedules guests.retention daily at 04:30', async () => {
    await registerJobs(boss, { now: () => BEAT });

    const schedules = await boss.getSchedules(QUEUES.guestsRetention);
    expect(QUEUES.guestsRetention).toBe('guests.retention');
    expect(schedules.map((s) => s.cron)).toEqual(['30 4 * * *']);
  });

  it('registerJobs schedules messages.send every minute', async () => {
    await registerJobs(boss, { now: () => BEAT });

    const schedules = await boss.getSchedules(QUEUES.messagesSend);
    expect(QUEUES.messagesSend).toBe('messages.send');
    expect(schedules.map((s) => s.cron)).toEqual(['* * * * *']);
  });

  it('registerJobs schedules messages.reminders hourly at minute 5', async () => {
    await registerJobs(boss, { now: () => BEAT });

    const schedules = await boss.getSchedules(QUEUES.messagesReminders);
    expect(QUEUES.messagesReminders).toBe('messages.reminders');
    expect(schedules.map((s) => s.cron)).toEqual(['5 * * * *']);
  });

  it('registerJobs schedules fnrh.submit every minute', async () => {
    await registerJobs(boss, { now: () => BEAT });

    const schedules = await boss.getSchedules(QUEUES.fnrhSubmit);
    expect(QUEUES.fnrhSubmit).toBe('fnrh.submit');
    expect(schedules.map((s) => s.cron)).toEqual(['* * * * *']);
  });

  it('registerJobs schedules fnrh.domains-refresh daily at 05:00', async () => {
    await registerJobs(boss, { now: () => BEAT });

    const schedules = await boss.getSchedules(QUEUES.fnrhDomainsRefresh);
    expect(QUEUES.fnrhDomainsRefresh).toBe('fnrh.domains-refresh');
    expect(schedules.map((s) => s.cron)).toEqual(['0 5 * * *']);
  });

  it('registerJobs schedules fnrh.import-precheckins every 30 minutes', async () => {
    await registerJobs(boss, { now: () => BEAT });

    const schedules = await boss.getSchedules(QUEUES.fnrhImportPrecheckins);
    expect(QUEUES.fnrhImportPrecheckins).toBe('fnrh.import-precheckins');
    expect(schedules.map((s) => s.cron)).toEqual(['*/30 * * * *']);
  });

  it('stop() resolves cleanly', async () => {
    await registerJobs(boss, { now: () => BEAT }, FAST);
    stopped = true;
    await expect(boss.stop({ graceful: true, timeout: 5000 })).resolves.toBeUndefined();
  });
});
