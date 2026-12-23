import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { forbidden } from 'next/navigation';

import { getSubscriptionView } from '@/modules/billing/subscription-view';
import { guardPage } from '@/server/auth/page-guard';
import { getTenantContext, hotelDisplayName } from '@/server/tenant-context';

import { CardReturnSync } from './card-return-sync';
import { SubscriptionPanel } from './subscription-panel';

export async function generateMetadata({
  params,
}: PageProps<'/[tenantSlug]/assinatura'>): Promise<Metadata> {
  const { tenantSlug } = await params;
  const ctx = await getTenantContext(tenantSlug);
  return { title: `Assinatura · ${hotelDisplayName(ctx)}` };
}

export default async function SubscriptionPage({
  params,
  searchParams,
}: PageProps<'/[tenantSlug]/assinatura'>) {
  const { tenantSlug } = await params;
  // Volta do checkout do cartão no Mercado Pago: o componente cliente sincroniza uma vez.
  const returning = (await searchParams).cartao === 'retorno';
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
      {view.canManage ? <CardReturnSync tenantSlug={tenantSlug} active={returning} /> : null}
      <SubscriptionPanel tenantSlug={tenantSlug} view={view} />
    </div>
  );
}
