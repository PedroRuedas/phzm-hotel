import { LoadingRegion } from '@/components/loading/loading-region';
import {
  ButtonSkeleton,
  CardSkeleton,
  PageHeaderSkeleton,
  SectionTitleSkeleton,
} from '@/components/loading/skeleton-blocks';

/** Skeleton da administração: o cabeçalho e dois hotéis. */
export default function AdminSubscriptionsLoading() {
  return (
    <main className="mx-auto flex w-full max-w-5xl flex-col px-4 py-8 sm:px-8">
      <LoadingRegion label="Carregando as assinaturas…" className="flex flex-col gap-8">
        <PageHeaderSkeleton title="w-48 sm:w-64" subtitle="w-56 max-w-full" />
        <CardSkeleton>
          <SectionTitleSkeleton title="w-48" hint="w-72 max-w-full" />
          <ButtonSkeleton className="w-56" />
        </CardSkeleton>
        <CardSkeleton>
          <SectionTitleSkeleton title="w-40" hint="w-64 max-w-full" />
          <ButtonSkeleton className="w-56" />
        </CardSkeleton>
      </LoadingRegion>
    </main>
  );
}
