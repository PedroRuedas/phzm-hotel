import { Hourglass, TriangleAlert } from 'lucide-react';

import { cn } from '@/lib/utils';
import { trialLabel } from '@/modules/tenants/trial';

/** Selo do teste grátis: ícone + texto (nunca só a cor). Mostarda nos últimos 7 dias. */
export function TrialBadge({ days }: { days: number }) {
  const ending = days <= 7;
  const Icon = ending ? TriangleAlert : Hourglass;
  return (
    <p
      className={cn(
        'inline-flex h-9 w-fit items-center gap-2 rounded-full px-3.5 text-sm font-medium tabular-nums',
        days <= 0
          ? 'bg-destructive/10 text-destructive'
          : ending
            ? 'bg-warning-soft text-warning-foreground dark:text-foreground'
            : 'bg-success-soft text-success',
      )}
    >
      <Icon aria-hidden="true" className="size-4" strokeWidth={2} />
      {trialLabel(days)}
    </p>
  );
}
