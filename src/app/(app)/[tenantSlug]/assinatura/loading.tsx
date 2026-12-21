import { LoadingRegion } from '@/components/loading/loading-region';
import {
  ButtonSkeleton,
  CardSkeleton,
  PageHeaderSkeleton,
  SectionTitleSkeleton,
} from '@/components/loading/skeleton-blocks';

/** Skeleton de Assinatura: a situação e o cartão de planos. */
export default function SubscriptionLoading() {
  return (
    <LoadingRegion label="Carregando a assinatura…" className="flex flex-col gap-8">
      <PageHeaderSkeleton title="w-48 sm:w-64" subtitle="w-72 max-w-full sm:w-[24rem]" />
      <CardSkeleton>
        <SectionTitleSkeleton title="w-40" hint="w-56 max-w-full" />
      </CardSkeleton>
      <CardSkeleton>
        <SectionTitleSkeleton title="w-32" hint="w-72 max-w-full" />
        <ButtonSkeleton className="w-40" />
      </CardSkeleton>
    </LoadingRegion>
  );
}
