import { LoadingRegion, TextLine } from '@/components/loading/loading-region';
import {
  CardSkeleton,
  PageHeaderSkeleton,
  SectionTitleSkeleton,
} from '@/components/loading/skeleton-blocks';
import { Skeleton } from '@/components/ui/skeleton';

/** Skeleton de Quartos: um cartão por tipo, com os dados, "Editar tipo" e as unidades. */
export default function RoomsLoading() {
  return (
    <LoadingRegion label="Carregando os quartos…" className="flex flex-col gap-10">
      <PageHeaderSkeleton title="w-40 sm:w-52" subtitle="w-72 max-w-full sm:w-[28rem]" />
      {[3, 2].map((units, t) => (
        <CardSkeleton key={t} className="gap-6">
          <div className="flex flex-col gap-3">
            <SectionTitleSkeleton size="2xl" title={t === 0 ? 'w-36' : 'w-44'} hint={null} />
            <div className="flex flex-wrap gap-x-6 gap-y-1">
              <TextLine size="sm" className="w-24" />
              <TextLine size="sm" className="w-28" />
              <TextLine size="sm" className="w-20" />
            </div>
            <div className="flex h-11 items-center">
              <Skeleton className="h-3.5 w-28" />
            </div>
          </div>
          <div className="flex flex-col gap-3">
            <TextLine className="w-20" />
            <div className="flex flex-col divide-y divide-border border-y border-border">
              {Array.from({ length: units }, (_, i) => (
                <div key={i} className="flex min-h-14 items-center gap-3 py-2">
                  <div className="flex flex-1 items-baseline gap-3">
                    <TextLine className="w-24" />
                    <TextLine size="sm" className="w-16" />
                  </div>
                  <Skeleton className="size-4 rounded-sm" />
                </div>
              ))}
            </div>
          </div>
        </CardSkeleton>
      ))}
    </LoadingRegion>
  );
}
