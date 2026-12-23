import { describe, expect, it, vi } from 'vitest';

import {
  cardCancelledKey,
  cardFailedKey,
  dueKey,
  dueSoonThreshold,
  enqueueBillingNotification,
  paidKey,
  statusKey,
  termsKey,
} from '@/modules/billing/notifications';
import type { TenantTx } from '@/server/db/tenant';

const TZ = 'America/Sao_Paulo';
const PAID_UNTIL = new Date('2027-01-10T03:00:00Z'); // meia-noite de 10/01 em São Paulo

describe('dueSoonThreshold', () => {
  it.each([
    ['2027-01-03T12:00:00-03:00', 7],
    ['2027-01-02T12:00:00-03:00', null],
    ['2027-01-07T12:00:00-03:00', 3],
    ['2027-01-09T23:30:00-03:00', 1],
    ['2027-01-10T08:00:00-03:00', null],
  ] as const)('em %s → %s', (now, expected) => {
    expect(dueSoonThreshold(PAID_UNTIL, new Date(now), TZ)).toBe(expected);
  });
});

describe('chaves da outbox', () => {
  it('formatos', () => {
    expect(dueKey(new Date('2027-01-10T03:00:00Z'), 3)).toBe('due:2027-01-10T03:00:00.000Z:3');
    expect(statusKey('PAST_DUE', PAID_UNTIL)).toBe('status:PAST_DUE:2027-01-10T03:00:00.000Z');
    expect(paidKey('p1')).toBe('paid:p1');
    expect(cardFailedKey('a1')).toBe('card_failed:a1');
    expect(cardCancelledKey('pa1')).toBe('card_cancelled:pa1');
    expect(termsKey('2027-02-01')).toBe('terms:2027-02-01');
  });
});

describe('enqueueBillingNotification', () => {
  function fakeTx(count: number) {
    const createMany = vi.fn().mockResolvedValue({ count });
    return { tx: { billingNotification: { createMany } } as unknown as TenantTx, createMany };
  }

  it('insere com skipDuplicates e devolve true quando entrou', async () => {
    const { tx, createMany } = fakeTx(1);
    const at = new Date('2027-01-12T03:00:00Z');
    const ok = await enqueueBillingNotification(
      tx,
      't1',
      'PAST_DUE',
      'status:PAST_DUE:x',
      { paidUntil: 'x' },
      { nextAttemptAt: at },
    );
    expect(ok).toBe(true);
    expect(createMany).toHaveBeenCalledWith({
      data: [
        {
          tenantId: 't1',
          kind: 'PAST_DUE',
          dedupeKey: 'status:PAST_DUE:x',
          data: { paidUntil: 'x' },
          status: 'PENDING',
          nextAttemptAt: at,
        },
      ],
      skipDuplicates: true,
    });
  });

  it('devolve false quando a chave já existia e respeita o status SKIPPED', async () => {
    const { tx, createMany } = fakeTx(0);
    const ok = await enqueueBillingNotification(
      tx,
      't1',
      'DUE_SOON',
      'due:x:7',
      {},
      {
        status: 'SKIPPED',
      },
    );
    expect(ok).toBe(false);
    expect(createMany.mock.calls[0]?.[0].data[0]).toMatchObject({ status: 'SKIPPED' });
    expect(createMany.mock.calls[0]?.[0].data[0]).not.toHaveProperty('nextAttemptAt');
  });
});
