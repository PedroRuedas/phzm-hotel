import { LoadingRegion, TextLine } from '@/components/loading/loading-region';
import {
  ButtonSkeleton,
  CardSkeleton,
  FieldSkeleton,
  PageHeaderSkeleton,
  SectionTitleSkeleton,
} from '@/components/loading/skeleton-blocks';
import { Skeleton } from '@/components/ui/skeleton';

/** Skeleton da Equipe: o convite e a tabela de pessoas. */
export default function TeamLoading() {
  return (
    <LoadingRegion label="Carregando a equipe…" className="flex flex-col gap-10">
      <PageHeaderSkeleton title="w-36 sm:w-44" subtitle="w-72 max-w-full sm:w-96" />

      <CardSkeleton className="gap-4">
        <SectionTitleSkeleton title="w-40" hint="w-80 max-w-full" />
        <div className="flex flex-col gap-5">
          <div className="grid gap-5 sm:grid-cols-[minmax(0,1fr)_14rem]">
            <FieldSkeleton label="w-14" />
            <FieldSkeleton label="w-12" />
          </div>
          <ButtonSkeleton className="w-full sm:w-40" />
        </div>
      </CardSkeleton>

      <div className="flex flex-col gap-4">
        <SectionTitleSkeleton title="w-56" hint={null} />
        <div className="overflow-hidden rounded-2xl border border-border bg-card">
          <div className="flex items-center justify-between bg-muted/60 px-4 py-3 sm:px-5">
            <TextLine size="sm" className="w-14" />
            <TextLine size="sm" className="hidden w-12 sm:block" />
            <TextLine size="sm" className="w-12" />
          </div>
          <div className="flex flex-col divide-y divide-border">
            {['w-40', 'w-32', 'w-36'].map((w) => (
              <div key={w} className="flex items-center justify-between px-4 py-3.5 sm:px-5">
                <TextLine className={w} />
                <TextLine className="hidden w-44 sm:block" />
                <Skeleton className="h-[1.625rem] w-20 rounded-full" />
              </div>
            ))}
          </div>
        </div>
      </div>
    </LoadingRegion>
  );
}
