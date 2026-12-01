import { cn } from '@/lib/utils';

/** Marca: monograma "P" em Fraunces numa telha terracota + nome. */
export function BrandMark({
  className,
  tone = 'default',
}: {
  className?: string;
  tone?: 'default' | 'inverse';
}) {
  return (
    <span className={cn('inline-flex items-center gap-2.5', className)}>
      <span
        aria-hidden="true"
        className="grid size-9 place-items-center rounded-lg bg-primary font-heading text-xl leading-none font-semibold text-primary-foreground"
        style={{ fontVariationSettings: '"SOFT" 100, "opsz" 36' }}
      >
        P
      </span>
      <span
        className={cn(
          'font-heading text-lg font-semibold tracking-tight',
          tone === 'inverse' ? 'text-sidebar-foreground' : 'text-foreground',
        )}
      >
        Phzm Hotel
      </span>
    </span>
  );
}
