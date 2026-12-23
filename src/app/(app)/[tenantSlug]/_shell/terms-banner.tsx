import { FileText } from 'lucide-react';
import Link from 'next/link';

import type { TermsStatus } from '@/modules/billing/terms-acceptance';

const DAY_MONTH = new Intl.DateTimeFormat('pt-BR', {
  timeZone: 'America/Sao_Paulo',
  day: '2-digit',
  month: '2-digit',
});

/** O texto da faixa e se ela leva à página de aceite; `null` quando não há o que avisar. */
export function termsBannerFor(status: TermsStatus): { text: string; action: boolean } | null {
  if (status.canAccept) {
    // Hotel sem aceite registrado: não é redirecionado, só avisado (spec §5.8).
    if (status.unaccepted) return { text: 'Os Termos de uso foram atualizados.', action: true };
    // O Dono pendente já é levado à página de reaceite; a faixa é só para o aviso prévio.
    if (!status.pending && status.upcoming && status.upcomingUnaccepted) {
      return {
        text: `Os termos vão mudar em ${DAY_MONTH.format(status.upcoming.effectiveAt)}.`,
        action: true,
      };
    }
    return null;
  }
  if (status.pending)
    return { text: 'O dono do hotel precisa aceitar os termos novos.', action: false };
  return null;
}

/**
 * Faixa dos termos no alto do painel (só informa; o redirecionamento do Dono é por página). Ícone
 * e texto, nunca só a cor.
 */
export function TermsBanner({ slug, status }: { slug: string; status: TermsStatus }) {
  const banner = termsBannerFor(status);
  if (!banner) return null;
  const page = `/${slug}/termos-atualizados`;
  return (
    <div
      role="status"
      data-testid="terms-banner"
      className="border-b border-border bg-secondary text-secondary-foreground"
    >
      <div className="mx-auto flex w-full max-w-5xl flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 sm:px-8 lg:px-12">
        <p className="flex min-w-0 flex-1 basis-64 items-start gap-2 text-sm font-medium">
          <FileText aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          <span>
            {banner.text}{' '}
            {banner.action ? (
              <Link
                href={page}
                className="underline underline-offset-4 hover:no-underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              >
                Ver o que muda.
              </Link>
            ) : null}
          </span>
        </p>
        {banner.action ? (
          <Link
            href={page}
            className="inline-flex min-h-11 items-center rounded-lg border border-current px-4 text-sm font-semibold underline-offset-4 hover:underline focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            Aceitar agora
          </Link>
        ) : null}
      </div>
    </div>
  );
}
