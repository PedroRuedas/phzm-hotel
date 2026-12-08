import { LoaderCircle } from 'lucide-react';

import { LoadingRegion, TextLine } from '@/components/loading/loading-region';
import { Skeleton } from '@/components/ui/skeleton';

/*
 * Skeletons das páginas do hóspede (Task 10). Ficam no cliente, nos momentos de espera do
 * fluxo, e não num `loading.tsx`: um `loading.tsx` aqui começaria a resposta antes da página
 * decidir o 404 (hotel sem reserva pelo site, token alheio), e o 404 sairia como 200.
 */

/** Cartões de quarto (foto ao lado no sm+, nome, detalhes, planos) enquanto a busca roda. */
export function SearchResultsSkeleton() {
  return (
    <LoadingRegion label="Buscando quartos livres…" progress="page" className="flex flex-col gap-5">
      <div className="flex flex-col gap-1">
        <div className="flex h-8 items-center sm:h-9">
          <Skeleton className="h-6 w-48 sm:h-7 sm:w-56" />
        </div>
        <TextLine size="sm" className="w-64 max-w-full" />
      </div>
      <div className="flex flex-col gap-5">
        {[0, 1].map((i) => (
          <div
            key={i}
            className="overflow-hidden rounded-2xl border border-border bg-card sm:grid sm:grid-cols-[12rem_minmax(0,1fr)]"
          >
            <Skeleton className="aspect-[16/10] w-full rounded-none sm:aspect-auto sm:h-full" />
            <div className="flex flex-col gap-4 p-5 sm:p-6">
              <div className="flex flex-col gap-1.5">
                <div className="flex h-8 items-center">
                  <Skeleton className="h-6 w-40" />
                </div>
                <TextLine size="sm" className="w-32" />
                <TextLine className="w-full" />
                <TextLine className="w-3/4" />
              </div>
              <div className="flex flex-col divide-y divide-border border-t border-border">
                <div className="flex flex-col gap-3 pt-4 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex flex-col gap-0.5">
                    <TextLine className="w-36" />
                    <TextLine size="sm" className="w-48" />
                  </div>
                  <Skeleton className="h-11 w-full rounded-lg sm:w-32" />
                </div>
              </div>
            </div>
          </div>
        ))}
      </div>
    </LoadingRegion>
  );
}

/**
 * A tela do Pix (`r/[token]`) em skeleton, por cima de tudo, enquanto a reserva é criada e a
 * página de pagamento carrega. Entra com atraso (não pisca se for rápido) e diz o que está
 * acontecendo; se a criação falhar, some e o erro aparece no formulário.
 */
export function PixPageSkeleton() {
  return (
    <LoadingRegion
      label="Reservando o seu quarto…"
      progress="page"
      slot="pix-skeleton"
      // Atraso só de opacidade: vale também com reduced-motion (senão a tela piscaria).
      className="animate-appear-late fixed inset-0 z-50 flex flex-col overflow-y-auto bg-background"
    >
      {/* Faixa escura compacta do topo (logo e nome do hotel): pulso, sem o brilho claro. */}
      <div aria-hidden="true" className="flex flex-col items-center gap-4 bg-sidebar px-4 py-6">
        <div className="size-14 animate-pulse rounded-lg bg-sidebar-accent motion-reduce:animate-none" />
        <div className="flex flex-col items-center gap-3">
          <div className="h-5 w-40 animate-pulse rounded-md bg-sidebar-accent motion-reduce:animate-none" />
          <span className="h-px w-12 bg-sidebar-primary" />
        </div>
      </div>
      <div className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-8 px-4 py-8 sm:px-8 sm:py-12">
        <div aria-hidden="true" className="flex flex-col gap-3">
          <p className="inline-flex w-fit items-center gap-1.5 rounded-full bg-muted px-3 py-1 text-sm font-medium text-muted-foreground">
            <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" />
            Reservando o seu quarto…
          </p>
          <div className="flex flex-col">
            <div className="flex h-10 items-center sm:h-[3.3rem]">
              <Skeleton className="h-8 w-80 max-w-full rounded-lg sm:h-10 sm:w-[30rem]" />
            </div>
          </div>
          <div className="flex max-w-2xl flex-col">
            <TextLine className="w-full" />
            <TextLine className="w-2/3" />
          </div>
        </div>
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_22rem] lg:items-start">
          <div
            aria-hidden="true"
            className="flex flex-col gap-5 rounded-2xl border border-border bg-card p-5 sm:p-6"
          >
            <div className="flex flex-col gap-1">
              <TextLine size="sm" className="w-28" />
              <div className="flex h-10 items-center sm:h-12">
                <Skeleton className="h-8 w-40 rounded-lg sm:h-10 sm:w-48" />
              </div>
            </div>
            <Skeleton className="h-16 rounded-xl" />
            <div className="flex flex-col gap-3 border-t border-border pt-5">
              <TextLine size="sm" className="w-40" />
              <Skeleton className="h-12 rounded-lg" />
              <Skeleton className="h-11 w-full rounded-lg sm:w-48" />
            </div>
            <div className="flex flex-col gap-3 border-t border-border pt-5">
              {['w-64', 'w-72', 'w-56'].map((w) => (
                <div key={w} className="flex items-center gap-3">
                  <Skeleton className="size-6 shrink-0 rounded-full" />
                  <TextLine className={`${w} max-w-full`} />
                </div>
              ))}
            </div>
          </div>
          <div
            aria-hidden="true"
            className="flex flex-col gap-5 rounded-2xl border border-border bg-card p-5 sm:p-6"
          >
            <div className="flex items-start justify-between gap-4">
              <div className="flex h-7 items-center">
                <Skeleton className="h-5 w-28" />
              </div>
              <div className="flex flex-col items-end gap-1">
                <TextLine size="xs" className="w-10" />
                <Skeleton className="h-5 w-24" />
              </div>
            </div>
            <div className="flex flex-col gap-0.5">
              <TextLine className="w-32" />
              <TextLine size="sm" className="w-48" />
              <TextLine size="sm" className="w-36" />
            </div>
            <div className="flex flex-col gap-2 border-t border-border pt-4">
              {[0, 1, 2].map((i) => (
                <div key={i} className="flex justify-between">
                  <TextLine size="sm" className="w-28" />
                  <TextLine size="sm" className="w-16" />
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </LoadingRegion>
  );
}
