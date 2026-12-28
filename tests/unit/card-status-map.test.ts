import { describe, expect, it } from 'vitest';

import { mapPreapprovalStatus } from '@/modules/billing/card-sync';

describe('mapPreapprovalStatus', () => {
  it('mapeia os 4 status do MP como na spec §5.1', () => {
    expect(mapPreapprovalStatus('pending')).toBe('PENDING');
    expect(mapPreapprovalStatus('authorized')).toBe('AUTHORIZED');
    expect(mapPreapprovalStatus('paused')).toBe('PAUSED');
    expect(mapPreapprovalStatus('cancelled')).toBe('CANCELLED');
  });
});
