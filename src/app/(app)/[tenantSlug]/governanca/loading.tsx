import { LoadingRegion, TextLine } from '@/components/loading/loading-region';
import { ButtonSkeleton, PageHeaderSkeleton } from '@/components/loading/skeleton-blocks';
import { Skeleton } from '@/components/ui/skeleton';

/** Skeleton da Governança: título e os grupos de quartos com o botão grande de cada um. */
export default function GovernancaLoading() {
  return (
    <LoadingRegion label="Carregando os quartos…" className="flex flex-col gap-8">
      <PageHeaderSkeleton title="w-44 sm:w-56" subtitle="w-60 sm:w-80" />
      {[3, 2].map((rooms, g) => (
        <div key={g} className="flex flex-col gap-3">
          <div className="flex items-center gap-2">
            <Skeleton className="h-6 w-24" />
            <Skeleton className="h-6 w-8 rounded-full" />
          </div>
          <div className="flex flex-col gap-3">
            {Array.from({ length: rooms }, (_, i) => (
              <div
                key={i}
                className="flex flex-col gap-3 rounded-2xl border border-border bg-card p-4"
              >
                <div className="flex items-center justify-between gap-3">
                  <TextLine className="w-24" />
                  <Skeleton className="h-[1.625rem] w-20 rounded-full" />
                </div>
                <ButtonSkeleton className="w-full" />
              </div>
            ))}
          </div>
        </div>
      ))}
    </LoadingRegion>
  );
}
