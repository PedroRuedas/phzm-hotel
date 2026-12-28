import { Lock, TriangleAlert } from 'lucide-react';
import Link from 'next/link';

import type { TenantStatus } from '@/generated/prisma/enums';
import { bannerFor, paidUntilOf } from '@/modules/billing/status-text';
import { can, type Role } from '@/server/auth/permissions';

/**
 * Faixa de atraso da assinatura, no alto do painel: ícone + texto (nunca só a cor). Só aparece
 * em `PAST_DUE`, `RESTRICTED` e `SUSPENDED`. Todos os papéis leem o aviso; "Pagar agora" é do
 * dono (`billing.manage`). Com cartão autorizado, o texto diz que a cobrança no cartão não passou.
 */
export function BillingBanner({
  slug,
  role,
  status,
  trialEndsAt,
  currentPeriodEnd,
  timezone,
  hasCard = false,
}: {
  slug: string;
  role: Role;
  status: TenantStatus;
  trialEndsAt: Date;
  currentPeriodEnd: Date | null;
  timezone: string;
  hasCard?: boolean;
}) {
  const text = bannerFor(status, paidUntilOf(status, trialEndsAt, currentPeriodEnd), timezone, {
    hasCard,
  });
  if (!text) return null;
  const Icon = status === 'PAST_DUE' ? TriangleAlert : Lock;
  const severe = status !== 'PAST_DUE';
  return (
    <div
      role="status"
      data-testid="billing-banner"
      className={
        severe
          ? 'border-b border-destructive/30 bg-destructive/10 text-destructive'
          : 'border-b border-warning/40 bg-warning-soft text-warning-foreground dark:text-foreground'
      }
    >
      <div className="mx-auto flex w-full max-w-5xl flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 sm:px-8 lg:px-12">
        <p className="flex min-w-0 flex-1 basis-64 items-start gap-2 text-sm font-medium">
          <Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          <span>{text}</span>
        </p>
        {can(role, 'billing.manage') ? (
          <Link
            href={`/${slug}/assinatura`}
            className="inline-flex min-h-11 items-center rounded-lg border border-current px-4 text-sm font-semibold underline-offset-4 hover:underline focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            Pagar agora
          </Link>
        ) : null}
      </div>
    </div>
  );
}
