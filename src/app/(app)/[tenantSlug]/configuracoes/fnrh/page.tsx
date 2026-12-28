import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { forbidden } from 'next/navigation';

import { getFnrhConnectionView } from '@/modules/fnrh/connection';
import { can } from '@/server/auth/permissions';
import { getTenantContext, hotelDisplayName } from '@/server/tenant-context';

import { FnrhPanel } from './fnrh-panel';

export async function generateMetadata({
  params,
}: PageProps<'/[tenantSlug]/configuracoes/fnrh'>): Promise<Metadata> {
  const { tenantSlug } = await params;
  const ctx = await getTenantContext(tenantSlug);
  return { title: `Ficha do governo · ${hotelDisplayName(ctx)}` };
}

export default async function FnrhSettingsPage({
  params,
}: PageProps<'/[tenantSlug]/configuracoes/fnrh'>) {
  const { tenantSlug } = await params;
  const ctx = await getTenantContext(tenantSlug);
  if (!can(ctx.role, 'settings.manage')) forbidden();
  const view = await getFnrhConnectionView(await headers(), tenantSlug);
  const when = (date: Date | null) =>
    date
      ? date.toLocaleString('pt-BR', {
          timeZone: ctx.tenant.timezone,
          dateStyle: 'short',
          timeStyle: 'short',
        })
      : null;

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-1.5">
        <h1 className="text-4xl font-semibold tracking-tight sm:text-5xl">Ficha do governo</h1>
        <p className="text-base text-muted-foreground">
          A conexão de {ctx.tenant.name} com a FNRH Digital, para a ficha do hóspede ir sozinha ao
          governo no check-in.
        </p>
      </header>
      <FnrhPanel
        tenantSlug={tenantSlug}
        view={{
          available: view.available,
          environment: view.environment,
          status: view.status,
          userMasked: view.userMasked,
          cpfLast4: view.cpfLast4,
          autoSubmit: view.autoSubmit,
          lastTestFailed: view.lastError !== null,
          lastCheckedLabel: when(view.lastCheckedAt),
          counters: view.counters,
          lastImportLabel: when(view.lastImportAt),
          cnpj: view.cnpj,
          cadastur: view.cadastur,
        }}
      />
    </div>
  );
}
