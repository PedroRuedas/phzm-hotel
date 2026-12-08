import { cn } from '@/lib/utils';

/**
 * Bloco de espera no lugar de um conteúdo que ainda vem do servidor. Decorativo
 * (`aria-hidden`): quem anuncia o carregamento é o contêiner (`LoadingRegion`). Fundo `muted`
 * com uma faixa de luz deslizando (`skeleton-sheen` em globals.css); com reduced-motion, liso.
 */
function Skeleton({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      aria-hidden="true"
      data-slot="skeleton"
      className={cn(
        'skeleton-sheen animate-shimmer rounded-md bg-muted motion-reduce:animate-none',
        className,
      )}
      {...props}
    />
  );
}

export { Skeleton };
