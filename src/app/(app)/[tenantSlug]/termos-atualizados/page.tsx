import { LogOut } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';

import { signOutAction } from '@/app/(auth)/entrar/actions';
import { formatLegalDate } from '@/components/legal/legal-document';
import { Button } from '@/components/ui/button';
import { termsStatusFor, versionToAccept } from '@/modules/billing/terms-acceptance';
import { getTenantContext, hotelDisplayName } from '@/server/tenant-context';

import { AcceptTermsForm } from './accept-form';

export async function generateMetadata({
  params,
}: PageProps<'/[tenantSlug]/termos-atualizados'>): Promise<Metadata> {
  const { tenantSlug } = await params;
  const ctx = await getTenantContext(tenantSlug);
  return { title: `Termos atualizados · ${hotelDisplayName(ctx)}` };
}

const linkClass =
  'inline-flex min-h-11 items-center font-medium text-primary underline underline-offset-4 hover:no-underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring';

/**
 * Reaceite dos termos (spec §5.8). O Dono lê o resumo e aceita; daqui só se sai por "Li e
 * aceito", "Assinatura" ou "Sair" (as outras páginas trazem o Dono de volta). Quem não é Dono vê
 * o aviso, sem botão. Não chama `redirectIfTermsPending` (seria um laço).
 */
export default async function TermsUpdatedPage({
  params,
}: PageProps<'/[tenantSlug]/termos-atualizados'>) {
  const { tenantSlug } = await params;
  const ctx = await getTenantContext(tenantSlug);
  const now = new Date();
  const status = await termsStatusFor(ctx.tenantId, ctx.role, now);
  const version = versionToAccept(status);
  const inForce = version !== null && version.effectiveAt.getTime() <= now.getTime();

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-1.5">
        <h1 className="font-heading text-4xl font-semibold tracking-tight sm:text-5xl">
          {version === null
            ? 'Termos em dia'
            : inForce
              ? 'Os termos mudaram'
              : 'Os termos vão mudar'}
        </h1>
        <p className="text-base text-muted-foreground">{ctx.tenant.name}</p>
      </header>

      {version === null ? (
        <section className="flex flex-col gap-4 rounded-2xl border border-border bg-card p-5 text-card-foreground sm:p-7">
          <p className="text-base">O hotel já aceitou os termos vigentes. Nada a fazer.</p>
          <Button asChild size="lg" className="w-full sm:w-fit">
            <Link href={`/${tenantSlug}`}>Voltar ao painel</Link>
          </Button>
        </section>
      ) : (
        <section
          aria-labelledby="termos-resumo"
          className="flex flex-col gap-5 rounded-2xl border border-border bg-card p-5 text-card-foreground sm:p-7"
        >
          <div className="flex flex-col gap-1">
            <h2 id="termos-resumo" className="text-2xl font-semibold tracking-tight">
              O que muda
            </h2>
            <p className="text-sm text-muted-foreground">
              {inForce ? 'Vale desde' : 'Vale a partir de'} {formatLegalDate(version.effectiveAt)}.
            </p>
          </div>
          <ul className="flex list-disc flex-col gap-2 pl-5 text-base">
            {version.summary.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          <div className="flex flex-wrap gap-x-6">
            <Link href={`/termos/${version.version}`} className={linkClass}>
              Ler os Termos de uso
            </Link>
            <Link href={`/privacidade/${version.version}`} className={linkClass}>
              Ler a Política de privacidade
            </Link>
          </div>
          {status.canAccept ? (
            <AcceptTermsForm tenantSlug={tenantSlug} version={version.version} />
          ) : (
            <p role="status" className="text-base font-medium">
              O dono do hotel precisa aceitar os termos novos.
            </p>
          )}
        </section>
      )}

      <nav aria-label="Outras opções" className="flex flex-wrap items-center gap-x-6 gap-y-2">
        {ctx.role !== 'housekeeping' ? (
          <Link href={`/${tenantSlug}/assinatura`} className={linkClass}>
            Assinatura
          </Link>
        ) : null}
        <form action={signOutAction}>
          <Button type="submit" variant="ghost" size="lg" className="min-h-11 px-2">
            <LogOut aria-hidden="true" className="size-5" strokeWidth={1.75} />
            Sair
          </Button>
        </form>
      </nav>
    </div>
  );
}
