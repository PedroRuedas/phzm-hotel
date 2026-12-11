import { LoadingRegion } from '@/components/loading/loading-region';
import {
  ButtonSkeleton,
  CardSkeleton,
  PageHeaderSkeleton,
  SectionTitleSkeleton,
} from '@/components/loading/skeleton-blocks';

/** Skeleton de Pagamentos: o cartão da conexão com o Mercado Pago. */
export default function PaymentsLoading() {
  return (
    <LoadingRegion label="Carregando os pagamentos…" className="flex flex-col gap-8">
      <PageHeaderSkeleton title="w-48 sm:w-64" subtitle="w-80 max-w-full sm:w-[28rem]" />
      <CardSkeleton>
        <SectionTitleSkeleton title="w-40" hint="w-72 max-w-full" />
        <ButtonSkeleton className="w-56" />
      </CardSkeleton>
    </LoadingRegion>
  );
}
