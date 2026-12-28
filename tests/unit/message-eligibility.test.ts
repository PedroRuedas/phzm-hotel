import { describe, expect, it } from 'vitest';

import { eligibleChannels } from '@/modules/messages/eligibility';

const base = {
  whatsappConfigured: true,
  phone: '+5511987654321',
  email: 'ana@example.com',
  optIn: 'OPTED_IN' as const,
  suppressed: false,
  anonymized: false,
  suspended: false,
  template: 'reserva_confirmada' as const,
};

describe('eligibleChannels', () => {
  it.each([
    ['everything in place', {}, ['WHATSAPP', 'EMAIL']],
    ['no opt-in', { optIn: 'NONE' as const }, ['EMAIL']],
    ['opted out', { optIn: 'OPTED_OUT' as const }, ['EMAIL']],
    ['suppressed number', { suppressed: true }, ['EMAIL']],
    ['suspended hotel', { suspended: true }, ['EMAIL']],
    ['WhatsApp not configured', { whatsappConfigured: false }, ['EMAIL']],
    ['no phone', { phone: null }, ['EMAIL']],
    ['anonymized guest', {}, []],
    ['no e-mail and no opt-in', { email: null, optIn: 'NONE' as const }, []],
    ['no e-mail with opt-in', { email: null }, ['WHATSAPP']],
    ['review: WhatsApp only', { template: 'pos_estadia_avaliacao' as const }, ['WHATSAPP']],
    [
      'review without opt-in: nothing',
      { template: 'pos_estadia_avaliacao' as const, optIn: 'NONE' as const },
      [],
    ],
  ])('%s', (label, override, expected) => {
    const input = { ...base, ...override, anonymized: label === 'anonymized guest' };
    expect(eligibleChannels(input)).toEqual(expected);
  });

  it('empty phone and e-mail strings count as absent', () => {
    expect(eligibleChannels({ ...base, phone: '', email: '' })).toEqual([]);
  });
});
