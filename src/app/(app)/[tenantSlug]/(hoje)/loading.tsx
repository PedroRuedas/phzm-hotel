import { LoadingRegion, TextLine } from '@/components/loading/loading-region';
import { ButtonSkeleton, PageHeaderSkeleton } from '@/components/loading/skeleton-blocks';
import { Skeleton } from '@/components/ui/skeleton';

/**
 * Skeleton do painel "Hoje" (e o padrão genérico do painel: título e blocos). Fica no grupo
 * `(hoje)` para cobrir só esta página: um `loading.tsx` em `[tenantSlug]/` envolveria também
 * os portões de permissão das abas, e o 403 delas sairia como 200.
 */
export default function TodayLoading() {
  return (
    <LoadingRegion label="Carregando o painel…" className="flex flex-col gap-10">
      <div className="flex flex-col gap-1.5">
        <TextLine size="sm" className="w-44" />
        <PageHeaderSkeleton title="w-28 sm:w-36" subtitle="w-56" />
      </div>
      <div className="flex flex-col gap-5 rounded-2xl border border-dashed border-input/60 bg-card/60 px-5 py-8 sm:px-10 sm:py-10">
        <div className="flex max-w-xl flex-col gap-2">
          <div className="flex h-8 items-center">
            <Skeleton className="h-6 w-72 max-w-full" />
          </div>
          <div className="flex flex-col">
            <TextLine className="w-full" />
            <TextLine className="w-4/5" />
          </div>
        </div>
        <div className="flex flex-col gap-2.5 sm:flex-row sm:gap-6">
          {['w-20', 'w-16', 'w-40'].map((w) => (
            <div key={w} className="flex items-center gap-2.5">
              <Skeleton className="size-9 rounded-lg" />
              <TextLine size="sm" className={w} />
            </div>
          ))}
        </div>
        <ButtonSkeleton className="w-full sm:w-48" />
      </div>
    </LoadingRegion>
  );
}
