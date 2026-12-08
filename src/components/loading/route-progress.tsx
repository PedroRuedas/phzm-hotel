import { cn } from '@/lib/utils';

/**
 * Barra fina e indeterminada no topo da área de conteúdo, na cor `primary` da marca.
 * Fixa (não empurra nada) e decorativa: o anúncio para leitor de tela fica com quem a usa.
 * Entra com um pequeno atraso (`animate-appear`, só opacidade), para não piscar em navegação
 * rápida; com reduced-motion o atraso continua, e só o deslizar para (a faixa inteira, mais
 * clara). `source` diz de onde ela vem: com uma barra de região (`loading.tsx`) na tela, a do
 * menu se esconde (globals.css), para nunca haver duas.
 *
 * `scope="content"`: começa depois da lateral do painel (lg+); `"page"`: a largura toda.
 */
export function RouteProgress({
  scope = 'content',
  source = 'region',
  className,
}: {
  scope?: 'content' | 'page';
  source?: 'region' | 'nav';
  className?: string;
}) {
  return (
    <div
      aria-hidden="true"
      data-slot="route-progress"
      data-source={source}
      className={cn(
        'animate-appear pointer-events-none fixed inset-x-0 top-0 z-50 h-[3px] overflow-hidden bg-primary/15',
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
