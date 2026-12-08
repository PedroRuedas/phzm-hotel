import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';

import { TextLine } from './loading-region';

/**
 * Peças de skeleton com as medidas das telas do painel (Task 10): o mesmo espaçamento, os
 * mesmos cantos e a altura de linha de cada texto, para o conteúdo entrar sem salto.
 */

/** Título da página (`text-4xl sm:text-5xl`: linha de 40px, 48px no sm) e a linha de apoio. */
export function PageHeaderSkeleton({
  title = 'w-40 sm:w-52',
  subtitle = 'w-72 max-w-full sm:w-[26rem]',
  back = false,
  className,
  children,
}: {
  /** Larguras do título e do subtítulo (o subtítulo some com `null`). */
  title?: string;
  subtitle?: string | null;
  /** Link "← Voltar" (botão ghost de 44px) acima do título. */
  back?: boolean;
  className?: string;
  /** Ação à direita (ex.: "Nova reserva"), como no cabeçalho real. */
  children?: React.ReactNode;
}) {
  const heading = (
    <div className="flex flex-col gap-1.5">
      <div className="flex h-10 items-center sm:h-12">
        <Skeleton className={cn('h-8 rounded-lg sm:h-10', title)} />
      </div>
      {subtitle ? <TextLine className={subtitle} /> : null}
    </div>
  );
  return (
    <div className={cn('flex flex-col gap-4', className)}>
      {back ? (
        <div className="flex h-11 items-center">
          <Skeleton className="h-4 w-24" />
        </div>
      ) : null}
      {children ? (
        <div className="flex flex-col gap-5 sm:flex-row sm:items-end sm:justify-between">
          {heading}
          {children}
        </div>
      ) : (
        heading
      )}
    </div>
  );
}

/** Rótulo + campo de 44px, como `TextField`/`SelectField`. */
export function FieldSkeleton({
  label = 'w-28',
  className,
}: {
  label?: string;
  className?: string;
}) {
  return (
    <div className={cn('flex flex-col gap-2', className)}>
      <TextLine size="sm" className={label} />
      <Skeleton className="h-11 rounded-lg" />
    </div>
  );
}

/** Botão de 44px (`h-11`). */
export function ButtonSkeleton({ className }: { className?: string }) {
  return <Skeleton className={cn('h-11 w-36 rounded-lg', className)} />;
}

/** Título de seção `text-xl` (linha de 28px) e, opcional, a dica `text-sm` embaixo. */
export function SectionTitleSkeleton({
  title = 'w-44',
  hint = 'w-64 max-w-full',
  size = 'xl',
}: {
  title?: string;
  hint?: string | null;
  /** `xl`: text-xl (28px); `2xl`: text-2xl (32px). */
  size?: 'xl' | '2xl';
}) {
  return (
    <div className="flex flex-col gap-1">
      <div className={cn('flex items-center', size === 'xl' ? 'h-7' : 'h-8')}>
        <Skeleton className={cn('rounded-md', size === 'xl' ? 'h-5' : 'h-6', title)} />
      </div>
      {hint ? <TextLine size="sm" className={hint} /> : null}
    </div>
  );
}

/** Cartão de seção do painel: `rounded-2xl border bg-card p-5 sm:p-7`. */
export function CardSkeleton({
  className,
  children,
}: {
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div
      aria-hidden="true"
      className={cn(
        'flex flex-col gap-5 rounded-2xl border border-border bg-card p-5 sm:p-7',
        className,
      )}
    >
      {children}
    </div>
  );
}
