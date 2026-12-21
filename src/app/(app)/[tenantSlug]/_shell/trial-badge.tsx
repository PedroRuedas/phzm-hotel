import { Hourglass, TriangleAlert } from 'lucide-react';
import Link from 'next/link';

import { cn } from '@/lib/utils';
import { trialLabel } from '@/modules/tenants/trial';

/**
 * Selo do teste grátis: ícone + texto (nunca só a cor). Mostarda nos últimos 7 dias, quando o
 * dono também ganha o link "Escolher plano" (`slug` presente só para ele).
 */
export function TrialBadge({ days, chooseSlug }: { days: number; chooseSlug?: string }) {
  const ending = days <= 7;
  const Icon = ending ? TriangleAlert : Hourglass;
  const badge = (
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
  if (!ending || !chooseSlug) return badge;
  return (
    <div className="flex flex-wrap items-center gap-3">
      {badge}
      <Link
        href={`/${chooseSlug}/assinatura`}
        className="inline-flex min-h-11 items-center rounded-lg px-2 text-sm font-semibold text-primary underline underline-offset-4 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        Escolher plano
      </Link>
    </div>
  );
}
