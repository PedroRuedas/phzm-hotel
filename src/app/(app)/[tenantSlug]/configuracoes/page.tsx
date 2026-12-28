import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { forbidden } from 'next/navigation';

import { getEnv } from '@/env';
import { getTenantPrivacySettings, getTenantSettings } from '@/modules/settings/settings';
import { can } from '@/server/auth/permissions';
import { storageConfigured } from '@/server/storage/get-storage';
import { getTenantContext, hotelDisplayName } from '@/server/tenant-context';

import { PrivacySettingsForm, SettingsForm } from './settings-form';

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
  if (!can(ctx.role, 'settings.manage')) forbidden();
  const requestHeaders = await headers();
  const settings = await getTenantSettings(requestHeaders, tenantSlug);
  const privacy = await getTenantPrivacySettings(requestHeaders, tenantSlug);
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
      <PrivacySettingsForm
        tenantSlug={tenantSlug}
        privacy={privacy}
        documentsAvailable={storageConfigured()}
      />
    </div>
  );
}
