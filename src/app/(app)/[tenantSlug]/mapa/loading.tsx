import { LoadingRegion, TextLine } from '@/components/loading/loading-region';
import { ButtonSkeleton, PageHeaderSkeleton } from '@/components/loading/skeleton-blocks';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';

/** 14 dias, a janela padrão do mapa. */
const DAYS = 14;

/** Tipos e quartos de exemplo, com as estadias (dia inicial e noites) de cada linha. */
const GROUPS = [
  {
    name: 'w-20',
    rooms: [
      [[1, 3]],
      [
        [0, 2],
        [5, 4],
      ],
      [],
      [[3, 6]],
    ],
  },
  {
    name: 'w-24',
    rooms: [
      [
        [2, 2],
        [8, 3],
      ],
      [[6, 5]],
      [[0, 4]],
    ],
  },
] as const;

/** Skeleton do mapa: cabeçalho de datas e grade quartos × dias (lista por dia no celular). */
export default function MapLoading() {
  return (
    <LoadingRegion label="Carregando o mapa…" className="flex flex-col gap-8">
      <div className="flex flex-col gap-5">
        <PageHeaderSkeleton title="w-32 sm:w-40" subtitle="w-60 sm:w-72" />
        {/* ← Semana / Hoje / Semana →  e  14 | 30 dias */}
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex gap-2">
            <ButtonSkeleton className="w-11 sm:w-28" />
            <ButtonSkeleton className="w-[4.5rem]" />
            <ButtonSkeleton className="w-11 sm:w-28" />
          </div>
          <div className="flex gap-1 rounded-xl bg-secondary p-1">
            <Skeleton className="h-11 w-[5.5rem] rounded-lg bg-card" />
            <div className="flex h-11 w-[5.5rem] items-center px-4">
              <Skeleton className="h-3.5 w-full" />
            </div>
          </div>
        </div>
      </div>

      <div className="flex flex-col gap-6">
        {/* Bloquear quarto / Nova reserva */}
        <div className="flex flex-col gap-3 sm:flex-row">
          <ButtonSkeleton className="w-full sm:w-44" />
          <ButtonSkeleton className="w-full sm:w-40" />
        </div>

        {/* Desktop: a grade. */}
        <div className="hidden overflow-hidden rounded-2xl border border-border bg-card lg:block">
          <div
            className="grid"
            style={{ gridTemplateColumns: `7rem repeat(${DAYS}, minmax(0, 1fr))` }}
          >
            <div className="flex items-end border-b border-border px-3 pb-2">
              <TextLine size="sm" className="w-12" />
            </div>
            {Array.from({ length: DAYS }, (_, i) => (
              <div
                key={i}
                className={cn(
                  'flex flex-col items-center gap-0 border-b border-border py-2',
                  i === 0 && 'bg-accent/60',
                )}
              >
                <TextLine size="xs" className="w-6" />
                <TextLine size="xs" className="w-8" />
              </div>
            ))}
            {GROUPS.map((group, g) => (
              <MapGroup key={g} name={group.name} rooms={group.rooms} />
            ))}
          </div>
        </div>

        {/* Celular: abas "Por dia / Por quarto", seletor de dia e a lista. */}
        <div className="flex flex-col gap-5 lg:hidden">
          <div className="flex gap-1 rounded-xl bg-secondary p-1">
            <Skeleton className="h-11 flex-1 rounded-lg bg-card" />
            <div className="h-11 flex-1" />
          </div>
          <div className="flex items-end gap-2">
            <ButtonSkeleton className="w-11" />
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              <TextLine size="sm" className="w-10" />
              <Skeleton className="h-11 rounded-lg" />
            </div>
            <ButtonSkeleton className="w-11" />
          </div>
          {[0, 1].map((s) => (
            <div key={s} className="flex flex-col">
              <TextLine className="w-28" />
              <div className="flex flex-col divide-y divide-border">
                {[0, 1].map((i) => (
                  <div key={i} className="flex flex-col gap-1.5 py-4">
                    <div className="flex items-center justify-between gap-2">
                      <TextLine className="w-36" />
                      <Skeleton className="h-[1.625rem] w-24 rounded-full" />
                    </div>
                    <TextLine size="sm" className="w-48" />
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>
    </LoadingRegion>
  );
}

function MapGroup({
  name,
  rooms,
}: {
  name: string;
  rooms: readonly (readonly (readonly [number, number])[])[];
}) {
  return (
    <>
      <div className="col-span-full flex h-8 items-center border-b border-border bg-secondary/50 px-3">
        <Skeleton className={cn('h-3.5', name)} />
      </div>
      {rooms.map((stays, r) => (
        <div key={r} className="col-span-full grid grid-cols-subgrid">
          <div className="flex h-14 items-center border-r border-b border-border px-3">
            <Skeleton className="h-3.5 w-9" />
          </div>
          <div
            className="relative grid h-14 items-center border-b border-border"
            style={{
              gridColumn: `2 / -1`,
              // Meias-colunas, como na grade real: a estadia vai da tarde da entrada à manhã da saída.
              gridTemplateColumns: `repeat(${2 * DAYS}, minmax(0, 1fr))`,
              backgroundImage: 'linear-gradient(to right, var(--border) 1px, transparent 1px)',
              backgroundSize: `calc(100% / ${DAYS}) 100%`,
            }}
          >
            {stays.map(([start, nights]) => (
              <Skeleton
                key={start}
                className="h-10 rounded-lg"
                style={{ gridColumn: `${2 * start + 2} / span ${2 * nights}`, gridRow: 1 }}
              />
            ))}
          </div>
        </div>
      ))}
    </>
  );
}
