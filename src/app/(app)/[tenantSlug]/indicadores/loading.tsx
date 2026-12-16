import { LoadingRegion, TextLine } from '@/components/loading/loading-region';
import { CardSkeleton, PageHeaderSkeleton } from '@/components/loading/skeleton-blocks';
import { Skeleton } from '@/components/ui/skeleton';

/** Skeleton dos Indicadores: período, cartões de número, barras por dia e tabela de canais. */
export default function IndicadoresLoading() {
  return (
    <LoadingRegion label="Carregando os indicadores…" className="flex flex-col gap-8">
      <PageHeaderSkeleton title="w-48 sm:w-64" subtitle="w-56 sm:w-80" />
      <div className="flex flex-wrap gap-2">
        {['w-16', 'w-32', 'w-24', 'w-28'].map((w) => (
          <Skeleton key={w} className={`h-11 rounded-full ${w}`} />
        ))}
      </div>
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {Array.from({ length: 6 }, (_, i) => (
          <CardSkeleton key={i} className="gap-3 sm:p-5">
            <TextLine className="w-24" />
            <Skeleton className="h-8 w-32" />
          </CardSkeleton>
        ))}
      </div>
      <CardSkeleton>
        <TextLine className="w-40" />
        {Array.from({ length: 7 }, (_, i) => (
          <div key={i} className="flex items-center gap-3">
            <TextLine className="w-14" />
            <Skeleton className="h-4 flex-1 rounded-full" />
            <TextLine className="w-10" />
          </div>
        ))}
      </CardSkeleton>
      <CardSkeleton>
        <TextLine className="w-32" />
        {Array.from({ length: 3 }, (_, i) => (
          <TextLine key={i} className="w-full" />
        ))}
      </CardSkeleton>
    </LoadingRegion>
  );
}
