import { LoadingRegion } from '@/components/loading/loading-region';
import {
  ButtonSkeleton,
  CardSkeleton,
  PageHeaderSkeleton,
  SectionTitleSkeleton,
} from '@/components/loading/skeleton-blocks';

/** Skeleton dos termos atualizados: o resumo e o botão de aceite. */
export default function TermsUpdatedLoading() {
  return (
    <LoadingRegion label="Carregando os termos…" className="flex flex-col gap-8">
      <PageHeaderSkeleton title="w-56 sm:w-72" subtitle="w-48 max-w-full" />
      <CardSkeleton>
        <SectionTitleSkeleton title="w-32" hint="w-56 max-w-full" />
        <ButtonSkeleton className="w-40" />
      </CardSkeleton>
    </LoadingRegion>
  );
}
