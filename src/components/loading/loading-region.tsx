import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';

import { RouteProgress } from './route-progress';

/**
 * Contêiner de um carregamento (os `loading.tsx` e os skeletons no cliente): anuncia uma vez
 * ao leitor de tela ("Carregando o mapa…") e põe a barra de progresso no topo. Sem
 * `aria-busy`: numa região viva ele faz o leitor de tela segurar o anúncio. Os blocos dentro dele são `Skeleton`, decorativos.
 */
export function LoadingRegion({
  label = 'Carregando…',
  progress = 'content',
  slot,
  className,
  children,
}: {
  label?: string;
  /** Onde fica a barra: só na área de conteúdo do painel, na página toda ou sem barra. */
  progress?: 'content' | 'page' | false;
  /** `data-slot` do contêiner (para testes e estilos). */
  slot?: string;
  className?: string;
  children?: React.ReactNode;
}) {
  return (
    <div role="status" aria-live="polite" data-slot={slot} className={className}>
      <span className="sr-only">{label}</span>
      {progress ? <RouteProgress scope={progress} /> : null}
      {children}
    </div>
  );
}

/**
 * Linha de texto falsa com a altura da linha real (a barra é mais baixa que a linha, como o
 * texto): `base` = text-base (24px), `sm` = text-sm (20px), `xs` = text-xs (16px).
 */
export function TextLine({
  size = 'base',
  className,
}: {
  size?: 'base' | 'sm' | 'xs';
  className?: string;
}) {
  return (
    <div aria-hidden="true" className={cn('flex items-center', LINE[size])}>
      <Skeleton className={cn('w-full', BAR[size], className)} />
    </div>
  );
}

const LINE = { base: 'h-6', sm: 'h-5', xs: 'h-4' } as const;
const BAR = { base: 'h-3.5', sm: 'h-3', xs: 'h-2.5' } as const;
