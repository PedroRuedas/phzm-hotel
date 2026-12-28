import { describe, expect, it } from 'vitest';

import type { MessageStatus } from '@/generated/prisma/enums';
import { advanceStatus, type MetaStatusName } from '@/modules/whatsapp/status';

describe('advanceStatus: status da Meta só andam para frente (§5.5.6)', () => {
  const table: Array<[MessageStatus, MetaStatusName, MessageStatus | null]> = [
    // Os casos do plano.
    ['READ', 'delivered', null],
    ['FAILED', 'sent', null],
    ['DELIVERED', 'failed', null],
    ['SENT', 'read', 'READ'],
    // Para frente.
    ['SENT', 'delivered', 'DELIVERED'],
    ['DELIVERED', 'read', 'READ'],
    ['SENT', 'failed', 'FAILED'],
    ['SENDING', 'sent', 'SENT'],
    // Repetido ou atrasado: ignora.
    ['SENT', 'sent', null],
    ['DELIVERED', 'delivered', null],
    ['DELIVERED', 'sent', null],
    ['READ', 'read', null],
    ['READ', 'sent', null],
    ['READ', 'failed', null],
    // FAILED é final.
    ['FAILED', 'delivered', null],
    ['FAILED', 'read', null],
    ['FAILED', 'failed', null],
    // Cancelada não volta a viver.
    ['CANCELLED', 'delivered', null],
    ['CANCELLED', 'failed', null],
  ];

  it.each(table)('%s + %s → %s', (current, incoming, expected) => {
    expect(advanceStatus(current, incoming)).toBe(expected);
  });
});
