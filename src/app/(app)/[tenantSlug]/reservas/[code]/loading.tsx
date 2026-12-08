import { LoadingRegion, TextLine } from '@/components/loading/loading-region';
import {
  ButtonSkeleton,
  PageHeaderSkeleton,
  SectionTitleSkeleton,
} from '@/components/loading/skeleton-blocks';
import { Skeleton } from '@/components/ui/skeleton';

/**
 * Skeleton da ficha da reserva: cabeçalho (código, hóspede, status, canal), resumo financeiro
 * com as ações, estadias e pagamentos, e a coluna do hóspede e da política.
 */
export default function FolioLoading() {
  return (
    <LoadingRegion label="Carregando a reserva…" className="flex flex-col gap-10">
      <div className="flex flex-col gap-2">
        <PageHeaderSkeleton back title="w-64 sm:w-80" subtitle={null} />
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <TextLine className="w-36" />
          <Skeleton className="h-[1.625rem] w-24 rounded-full" />
          <TextLine className="w-20" />
        </div>
      </div>

      <div className="flex flex-col gap-5 rounded-2xl bg-card px-5 py-5 sm:px-6">
        <div className="grid grid-cols-3 gap-4">
          {['w-12', 'w-10', 'w-12'].map((label, i) => (
            <div key={i} className="flex flex-col gap-1">
              <TextLine size="sm" className={label} />
              <div className="flex h-7 items-center">
                <Skeleton className="h-5 w-24 max-w-full sm:h-6 sm:w-28" />
              </div>
            </div>
          ))}
        </div>
        <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap">
          <ButtonSkeleton className="w-full sm:w-44" />
          <ButtonSkeleton className="w-full sm:w-36" />
          <ButtonSkeleton className="w-full sm:w-40" />
        </div>
      </div>

      <div className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_18rem]">
        <div className="flex min-w-0 flex-col gap-10">
          <div className="flex flex-col gap-5">
            <SectionTitleSkeleton title="w-28" hint={null} />
            <div className="flex flex-col gap-4">
              <div className="flex items-start gap-3">
                <Skeleton className="mt-0.5 size-9 shrink-0 rounded-full" />
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <div className="flex h-7 items-center">
                    <Skeleton className="h-5 w-48" />
                  </div>
                  <TextLine size="sm" className="w-56" />
                  <TextLine size="sm" className="w-40" />
                </div>
              </div>
              <div className="flex flex-col">
                {[0, 1, 2].map((i) => (
                  <div key={i} className="flex items-center justify-between py-1.5">
                    <TextLine size="sm" className="w-28" />
                    <TextLine size="sm" className="w-16" />
                  </div>
                ))}
                <div className="flex items-center justify-between border-t border-border pt-2.5">
                  <TextLine size="sm" className="w-24" />
                  <TextLine size="sm" className="w-20" />
                </div>
              </div>
            </div>
          </div>

          <div className="flex flex-col gap-4">
            <SectionTitleSkeleton title="w-32" hint={null} />
            <div className="flex flex-col divide-y divide-border">
              {[0, 1].map((i) => (
                <div key={i} className="flex items-start justify-between gap-4 py-3">
                  <div className="flex flex-col gap-0.5">
                    <TextLine size="sm" className="w-36" />
                    <TextLine size="sm" className="w-28" />
                  </div>
                  <TextLine size="sm" className="w-20" />
                </div>
              ))}
            </div>
          </div>
        </div>

        <div className="flex flex-col gap-10">
          <div className="flex flex-col gap-3">
            <SectionTitleSkeleton title="w-24" hint={null} />
            <TextLine className="w-40" />
            <div className="flex h-11 items-center">
              <Skeleton className="h-3.5 w-36" />
            </div>
            <div className="flex h-11 items-center">
              <Skeleton className="h-3.5 w-48" />
            </div>
          </div>
          <div className="flex flex-col gap-3">
            <SectionTitleSkeleton title="w-52" hint={null} />
            <div className="flex flex-col">
              <TextLine size="sm" className="w-full" />
              <TextLine size="sm" className="w-full" />
              <TextLine size="sm" className="w-3/4" />
            </div>
          </div>
        </div>
      </div>
    </LoadingRegion>
  );
}
