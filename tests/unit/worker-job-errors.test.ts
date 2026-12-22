import { beforeEach, describe, expect, it, vi } from 'vitest';

const reportJobError = vi.fn();
vi.mock('@/worker/sentry', () => ({ reportJobError }));

const failure = new Error('banco fora do ar');
vi.mock('@/worker/jobs/heartbeat', () => ({ runHeartbeat: vi.fn() }));
vi.mock('@/worker/jobs/purge-rate-limit', () => ({ runPurgeRateLimit: vi.fn() }));
vi.mock('@/worker/jobs/expire-reservations', () => ({ runExpireReservations: vi.fn() }));
vi.mock('@/worker/jobs/refresh-mp-tokens', () => ({ runRefreshMpTokens: vi.fn() }));
vi.mock('@/worker/jobs/payments-sweep', () => ({ runPaymentsSweep: vi.fn() }));
vi.mock('@/worker/jobs/ical-sync', () => ({ runIcalSync: vi.fn() }));
vi.mock('@/worker/jobs/billing-tick', () => ({
  runBillingTick: vi.fn(() => Promise.reject(failure)),
}));

const { registerJobs, QUEUES } = await import('@/worker/boss');

/** pg-boss falso: guarda os handlers registrados por fila. */
function fakeBoss() {
  const handlers = new Map<string, () => Promise<void>>();
  const boss = {
    createQueue: vi.fn(async () => undefined),
    schedule: vi.fn(async () => undefined),
    work: vi.fn(async (queue: string, _options: unknown, handler: () => Promise<void>) => {
      handlers.set(queue, handler);
      return queue;
    }),
  };
  return { boss, handlers };
}

describe('erros dos jobs do worker', () => {
  beforeEach(() => reportJobError.mockClear());

  it('job que falha é registrado com o nome da fila e continua falhando para o pg-boss', async () => {
    const { boss, handlers } = fakeBoss();
    await registerJobs(boss as never, { now: () => new Date() });

    await expect(handlers.get(QUEUES.billingTick)!()).rejects.toBe(failure);
    expect(reportJobError).toHaveBeenCalledWith(QUEUES.billingTick, failure);
  });

  it('job que dá certo não registra nada', async () => {
    const { boss, handlers } = fakeBoss();
    await registerJobs(boss as never, { now: () => new Date() });

    await handlers.get(QUEUES.heartbeat)!();
    expect(reportJobError).not.toHaveBeenCalled();
  });
});
