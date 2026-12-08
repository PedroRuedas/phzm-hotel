import { LoadingRegion, TextLine } from '@/components/loading/loading-region';
import {
  ButtonSkeleton,
  FieldSkeleton,
  PageHeaderSkeleton,
  SectionTitleSkeleton,
} from '@/components/loading/skeleton-blocks';
import { Skeleton } from '@/components/ui/skeleton';

/** Skeleton da nova reserva: hóspede, uma estadia e o resumo com o total ao lado. */
export default function NewReservationLoading() {
  return (
    <LoadingRegion label="Carregando o formulário…" className="flex flex-col gap-8">
      <PageHeaderSkeleton back title="w-56 sm:w-80" subtitle="w-80 max-w-full sm:w-[30rem]" />

      <div className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_18rem] lg:items-start">
        <div className="flex min-w-0 flex-col gap-10">
          <div className="flex flex-col gap-5">
            <SectionTitleSkeleton title="w-24" hint={null} />
            <FieldSkeleton label="w-32" />
            <div className="grid gap-5 sm:grid-cols-2">
              <FieldSkeleton label="w-36" />
              <FieldSkeleton label="w-32" />
            </div>
          </div>

          <div className="flex flex-col gap-5">
            <SectionTitleSkeleton title="w-20" hint={null} />
            <div className="flex min-w-0 flex-col gap-5 rounded-2xl bg-card px-4 py-5 sm:px-6">
              <div className="flex min-h-11 items-center">
                <Skeleton className="h-5 w-24" />
              </div>
              <div className="grid gap-5 sm:grid-cols-2">
                <FieldSkeleton label="w-28" />
                <FieldSkeleton label="w-16" />
                <FieldSkeleton label="w-16" />
                <FieldSkeleton label="w-12" />
              </div>
              <div className="grid grid-cols-2 gap-4">
                <FieldSkeleton label="w-16" />
                <FieldSkeleton label="w-16" />
              </div>
            </div>
            <ButtonSkeleton className="w-full sm:w-56" />
          </div>
        </div>

        <div className="flex flex-col gap-4 rounded-2xl bg-card px-5 py-5">
          <div className="flex items-center justify-between gap-4">
            <TextLine size="sm" className="w-10" />
            <Skeleton className="h-6 w-28" />
          </div>
          <TextLine size="sm" className="w-full" />
          <TextLine size="sm" className="w-2/3" />
          <ButtonSkeleton className="w-full" />
        </div>
      </div>
    </LoadingRegion>
  );
}
