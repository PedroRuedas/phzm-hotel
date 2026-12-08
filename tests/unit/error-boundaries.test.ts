import { Children, isValidElement, type ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

import TenantError from '@/app/(app)/[tenantSlug]/error';
import GlobalError from '@/app/global-error';
import { Button } from '@/components/ui/button';

function findRetryButton(node: ReactNode): (() => void) | undefined {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<{ children?: ReactNode; onClick?: () => void }>(child)) continue;
    const { children, onClick } = child.props;
    if (child.type === Button && children === 'Tentar novamente') return onClick;
    const retry = findRetryButton(children);
    if (retry) return retry;
  }
}

it.each([
  ['global', GlobalError],
  ['do hotel', TenantError],
] as const)('o botão do erro %s chama reset', (_, ErrorBoundary) => {
  const reset = vi.fn();
  const retry = findRetryButton(ErrorBoundary({ reset }));
  retry?.();
  expect(reset).toHaveBeenCalledOnce();
});
