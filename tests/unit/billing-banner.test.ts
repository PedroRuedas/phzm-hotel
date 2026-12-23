import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';

import { BillingBanner } from '@/app/(app)/[tenantSlug]/_shell/billing-banner';

it.each(['PAST_DUE', 'RESTRICTED', 'SUSPENDED'] as const)(
  'faixa %s oferece pagamento apenas ao Dono',
  (status) => {
    for (const role of ['owner', 'manager', 'front_desk'] as const) {
      const html = renderToStaticMarkup(
        createElement(BillingBanner, {
          slug: 'hotel',
          role,
          status,
          trialEndsAt: new Date('2034-01-01'),
          currentPeriodEnd: new Date('2034-02-01'),
          timezone: 'America/Sao_Paulo',
        }),
      );
      expect(html).toContain('data-testid="billing-banner"');
      if (role === 'owner') {
        expect(html).toContain('Pagar agora');
        expect(html).toContain('href="/hotel/assinatura"');
      } else {
        expect(html).not.toContain('Pagar agora');
        expect(html).not.toContain('href="/hotel/assinatura"');
      }
    }
  },
);
