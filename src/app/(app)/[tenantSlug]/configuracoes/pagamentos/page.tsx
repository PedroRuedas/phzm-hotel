import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { forbidden } from 'next/navigation';

import { redirectIfTermsPending } from '@/app/(app)/[tenantSlug]/_lib/terms-gate';
import { getConnectionView } from '@/modules/payments/connection';
import { can } from '@/server/auth/permissions';
import { getTenantContext, hotelDisplayName } from '@/server/tenant-context';

import { PaymentsPanel } from './payments-panel';

export async function generateMetadata({
  params,
}: PageProps<'/[tenantSlug]/configuracoes/pagamentos'>): Promise<Metadata> {
  const { tenantSlug } = await params;
  const ctx = await getTenantContext(tenantSlug);
  return { title: `Pagamentos · ${hotelDisplayName(ctx)}` };
}

const ERRORS: Record<string, string> = {
  negado: 'A autorização foi cancelada no Mercado Pago. Quando quiser, é só conectar de novo.',
  sessao:
    'Este link de conexão foi aberto por outra pessoa. Por segurança, nada foi conectado: quem é dono do hotel deve conectar de novo.',
  permissao: 'Só o dono do hotel pode conectar o Mercado Pago.',
  suspenso: 'Assinatura suspensa. Regularize a assinatura para conectar o Mercado Pago.',
  'mercado-pago':
    'O Mercado Pago não respondeu como esperado. Espere um pouco e tente conectar de novo.',
};

export default async function PaymentsPage({
  params,
  searchParams,
}: PageProps<'/[tenantSlug]/configuracoes/pagamentos'>) {
  const { tenantSlug } = await params;
  const query = await searchParams;
  const ctx = await getTenantContext(tenantSlug);
  await redirectIfTermsPending(ctx);
  if (!can(ctx.role, 'settings.manage')) forbidden();
  const view = await getConnectionView(await headers(), tenantSlug);
  const erro = typeof query.erro === 'string' ? (ERRORS[query.erro] ?? null) : null;
  const justConnected = query.conectado === '1' && view.status === 'CONNECTED';

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-1.5">
        <h1 className="text-4xl font-semibold tracking-tight sm:text-5xl">Pagamentos</h1>
        <p className="text-base text-muted-foreground">
          A conta do Mercado Pago onde {ctx.tenant.name} recebe o sinal por Pix.
        </p>
      </header>
      <PaymentsPanel
        tenantSlug={tenantSlug}
        view={{
          status: view.status,
          nickname: view.nickname,
          mpUserId: view.mpUserId,
          liveMode: view.liveMode,
          canManage: view.canManage,
          connectAvailable: view.connectAvailable,
          testAccountAvailable: view.testAccountAvailable,
          expiresLabel: view.expiresAt
            ? view.expiresAt.toLocaleDateString('pt-BR', { timeZone: ctx.tenant.timezone })
            : null,
        }}
        error={erro}
        justConnected={justConnected}
      />
    </div>
  );
}
