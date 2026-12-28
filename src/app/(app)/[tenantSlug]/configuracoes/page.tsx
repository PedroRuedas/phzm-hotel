import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { forbidden } from 'next/navigation';

import { redirectIfTermsPending } from '@/app/(app)/[tenantSlug]/_lib/terms-gate';
import { getEnv } from '@/env';
import { getTenantSettings } from '@/modules/settings/settings';
import { can } from '@/server/auth/permissions';
import { getTenantContext, hotelDisplayName } from '@/server/tenant-context';

import { SettingsForm } from './settings-form';

export async function generateMetadata({
  params,
}: PageProps<'/[tenantSlug]/configuracoes'>): Promise<Metadata> {
  const { tenantSlug } = await params;
  const ctx = await getTenantContext(tenantSlug);
  return { title: `Configurações · ${hotelDisplayName(ctx)}` };
}

export default async function SettingsPage({ params }: PageProps<'/[tenantSlug]/configuracoes'>) {
  const { tenantSlug } = await params;
  const ctx = await getTenantContext(tenantSlug);
  await redirectIfTermsPending(ctx);
  if (!can(ctx.role, 'settings.manage')) forbidden();
  const settings = await getTenantSettings(await headers(), tenantSlug);
  const publicUrl = `${getEnv().APP_URL.replace(/\/$/, '')}/reservar/${tenantSlug}`;

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-1.5">
        <h1 className="text-4xl font-semibold tracking-tight sm:text-5xl">Configurações</h1>
        <p className="text-base text-muted-foreground">
          Sinal, prazos, chave Pix e a página de reservas de {ctx.tenant.name}.
        </p>
      </header>
      <SettingsForm tenantSlug={tenantSlug} settings={settings} publicUrl={publicUrl} />
    </div>
  );
}
