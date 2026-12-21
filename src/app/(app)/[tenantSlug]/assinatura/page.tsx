import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { forbidden } from 'next/navigation';

import { getSubscriptionView } from '@/modules/billing/subscription-view';
import { guardPage } from '@/server/auth/page-guard';
import { getTenantContext, hotelDisplayName } from '@/server/tenant-context';

import { SubscriptionPanel } from './subscription-panel';

export async function generateMetadata({
  params,
}: PageProps<'/[tenantSlug]/assinatura'>): Promise<Metadata> {
  const { tenantSlug } = await params;
  const ctx = await getTenantContext(tenantSlug);
  return { title: `Assinatura · ${hotelDisplayName(ctx)}` };
}

export default async function SubscriptionPage({ params }: PageProps<'/[tenantSlug]/assinatura'>) {
  const { tenantSlug } = await params;
  const ctx = await getTenantContext(tenantSlug);
  if (ctx.role === 'housekeeping') forbidden();
  const requestHeaders = await headers();
  const view = await guardPage(`/${tenantSlug}/assinatura`, () =>
    getSubscriptionView(requestHeaders, tenantSlug),
  );

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-1.5">
        <h1 className="font-heading text-4xl font-semibold tracking-tight sm:text-5xl">
          Assinatura
        </h1>
        <p className="text-base text-muted-foreground">{ctx.tenant.name}</p>
      </header>
      <SubscriptionPanel tenantSlug={tenantSlug} view={view} />
    </div>
  );
}
