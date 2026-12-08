import { cn } from '@/lib/utils';

/**
 * Barra fina e indeterminada no topo da área de conteúdo, na cor `primary` da marca.
 * Fixa (não empurra nada) e decorativa: o anúncio para leitor de tela fica com quem a usa.
 * Entra com um pequeno atraso (`animate-appear`), para não piscar em navegação rápida.
 * Com reduced-motion, fica parada: a faixa inteira, mais clara.
 *
 * `scope="content"`: começa depois da lateral do painel (lg+); `"page"`: a largura toda.
 */
export function RouteProgress({
  scope = 'content',
  className,
}: {
  scope?: 'content' | 'page';
  className?: string;
}) {
  return (
    <div
      aria-hidden="true"
      data-slot="route-progress"
      className={cn(
        'animate-appear pointer-events-none fixed inset-x-0 top-0 z-50 h-[3px] overflow-hidden bg-primary/15 motion-reduce:animate-none',
        scope === 'content' && 'lg:left-[17rem]',
        className,
      )}
    >
      <div
        data-slot="route-progress-bar"
        className="animate-progress h-full w-2/5 rounded-full bg-primary motion-reduce:w-full motion-reduce:animate-none motion-reduce:opacity-60"
      />
    </div>
  );
}
