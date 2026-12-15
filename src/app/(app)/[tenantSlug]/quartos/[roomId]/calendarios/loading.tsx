import { LoadingRegion, TextLine } from '@/components/loading/loading-region';
import {
  CardSkeleton,
  PageHeaderSkeleton,
  SectionTitleSkeleton,
} from '@/components/loading/skeleton-blocks';
import { Skeleton } from '@/components/ui/skeleton';

/** Skeleton dos calendários do quarto: importar (lista + formulário) e os três links. */
export default function RoomCalendarsLoading() {
  return (
    <LoadingRegion label="Carregando os calendários…" className="flex flex-col gap-10">
      <PageHeaderSkeleton title="w-64 sm:w-96" subtitle="w-72 max-w-full sm:w-[36rem]" />
      <CardSkeleton className="gap-5">
        <SectionTitleSkeleton size="2xl" title="w-64" />
        <div className="flex flex-col gap-3 rounded-xl border border-border p-4">
          <TextLine className="w-40" />
          <TextLine size="sm" className="w-52" />
          <Skeleton className="h-11 w-44" />
        </div>
      </CardSkeleton>
      <CardSkeleton className="gap-5">
        <SectionTitleSkeleton size="2xl" title="w-56" />
        <div className="grid gap-3 lg:grid-cols-3">
          {[0, 1, 2].map((i) => (
            <div key={i} className="flex flex-col gap-3 rounded-xl border border-border p-4">
              <TextLine className="w-36" />
              <Skeleton className="h-14 w-full" />
              <Skeleton className="h-11 w-40" />
            </div>
          ))}
        </div>
      </CardSkeleton>
    </LoadingRegion>
  );
}
