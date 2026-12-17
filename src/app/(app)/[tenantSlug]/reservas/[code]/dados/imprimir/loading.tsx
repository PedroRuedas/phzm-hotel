import { LoadingRegion, TextLine } from '@/components/loading/loading-region';
import { ButtonSkeleton } from '@/components/loading/skeleton-blocks';
import { Skeleton } from '@/components/ui/skeleton';

/** Skeleton da versão para imprimir: voltar e imprimir, título e a folha com os dados. */
export default function GuestDataPrintLoading() {
  return (
    <LoadingRegion label="Preparando os dados do hóspede…" className="flex flex-col gap-8">
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex h-11 items-center">
          <Skeleton className="h-4 w-36" />
        </div>
        <ButtonSkeleton className="w-52" />
      </div>
      <div className="flex flex-col gap-1">
        <Skeleton className="h-8 w-56 rounded-lg" />
        <TextLine size="sm" className="w-80 max-w-full" />
      </div>
      <div className="flex flex-col gap-5 border-t border-border pt-6">
        <Skeleton className="h-6 w-44" />
        <div className="grid gap-4 sm:grid-cols-2">
          {Array.from({ length: 8 }, (_, i) => (
            <div key={i} className="flex flex-col gap-1">
              <TextLine size="sm" className="w-24" />
              <TextLine className="w-48 max-w-full" />
            </div>
          ))}
        </div>
      </div>
    </LoadingRegion>
  );
}
