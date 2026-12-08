import { LoadingRegion, TextLine } from '@/components/loading/loading-region';
import {
  ButtonSkeleton,
  CardSkeleton,
  FieldSkeleton,
  PageHeaderSkeleton,
  SectionTitleSkeleton,
} from '@/components/loading/skeleton-blocks';
import { Skeleton } from '@/components/ui/skeleton';

/** Skeleton das Tarifas: tipos, a prévia do mês (calendário), regras e planos. */
export default function RatesLoading() {
  return (
    <LoadingRegion label="Carregando as tarifas…" className="flex flex-col gap-10">
      <PageHeaderSkeleton title="w-36 sm:w-48" subtitle="w-80 max-w-full sm:w-[32rem]" />

      <div className="-mt-4 flex flex-wrap gap-2">
        <ButtonSkeleton className="w-28" />
        <ButtonSkeleton className="w-28" />
      </div>

      <CardSkeleton className="p-4 sm:p-7">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
          <SectionTitleSkeleton size="2xl" title="w-64" hint="w-56" />
          <div className="flex gap-2">
            <ButtonSkeleton className="w-11" />
            <ButtonSkeleton className="w-11" />
          </div>
        </div>
        <div className="grid grid-cols-7 gap-0.5 sm:gap-1">
          {Array.from({ length: 7 }, (_, i) => (
            <div key={`d${i}`} className="flex justify-center pb-1">
              <TextLine size="xs" className="w-6 sm:w-8" />
            </div>
          ))}
          {Array.from({ length: 35 }, (_, i) => (
            <Skeleton key={i} className="h-14 rounded-lg sm:h-20" />
          ))}
        </div>
      </CardSkeleton>

      {['w-48', 'w-40'].map((title) => (
        <CardSkeleton key={title} className="gap-6">
          <SectionTitleSkeleton size="2xl" title={title} hint="w-80 max-w-full" />
          <div className="flex flex-col divide-y divide-border border-y border-border">
            {[0, 1].map((i) => (
              <div key={i} className="flex items-center justify-between gap-4 py-2.5">
                <div className="flex flex-col gap-0.5">
                  <TextLine className="w-40" />
                  <TextLine size="sm" className="w-56 max-w-full" />
                </div>
                <ButtonSkeleton className="w-24" />
              </div>
            ))}
          </div>
          <div className="grid gap-5 sm:grid-cols-2">
            <FieldSkeleton label="w-16" />
            <FieldSkeleton label="w-24" />
          </div>
        </CardSkeleton>
      ))}
    </LoadingRegion>
  );
}
