import { LoadingRegion, TextLine } from '@/components/loading/loading-region';
import { ButtonSkeleton, PageHeaderSkeleton } from '@/components/loading/skeleton-blocks';
import { Skeleton } from '@/components/ui/skeleton';

/** Larguras do nome e do código de cada linha: varia, como uma lista de verdade. */
const ROWS = [
  ['w-40', 'w-44'],
  ['w-32', 'w-40'],
  ['w-48', 'w-44'],
  ['w-36', 'w-24'],
  ['w-44', 'w-40'],
  ['w-28', 'w-44'],
  ['w-40', 'w-36'],
] as const;

/**
 * Skeleton da lista de reservas: cabeçalho com "Nova reserva", busca, filtros e as linhas.
 * No grupo `(lista)` para cobrir só a lista (a ficha e a nova reserva têm os seus).
 */
export default function ReservationsLoading() {
  return (
    <LoadingRegion label="Carregando as reservas…" className="flex flex-col gap-8">
      <PageHeaderSkeleton title="w-44 sm:w-56" subtitle="w-80 max-w-full sm:w-[28rem]">
        <ButtonSkeleton className="w-full sm:w-40" />
      </PageHeaderSkeleton>

      <div className="flex flex-col gap-2">
        <TextLine size="sm" className="w-28" />
        <div className="flex gap-2">
          <Skeleton className="h-11 min-w-0 flex-1 rounded-lg" />
          <ButtonSkeleton className="w-11 sm:w-28" />
        </div>
      </div>

      <div className="flex flex-wrap gap-2">
        <ButtonSkeleton className="w-24" />
        <ButtonSkeleton className="w-44" />
      </div>

      <div className="flex flex-col divide-y divide-border">
        {ROWS.map(([name, code], i) => (
          <div
            key={i}
            className="flex flex-col gap-1.5 px-2 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-6"
          >
            <div className="flex flex-col gap-0.5">
              <TextLine className={name} />
              <TextLine size="sm" className={code} />
            </div>
            <div className="flex items-center gap-3">
              <Skeleton className="h-[1.625rem] w-24 rounded-full" />
              <TextLine size="sm" className="w-20" />
              <TextLine size="sm" className="w-24" />
            </div>
          </div>
        ))}
      </div>
    </LoadingRegion>
  );
}
