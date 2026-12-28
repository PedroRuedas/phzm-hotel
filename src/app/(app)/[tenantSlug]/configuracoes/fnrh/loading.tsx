import { LoadingRegion } from '@/components/loading/loading-region';
import {
  ButtonSkeleton,
  CardSkeleton,
  FieldSkeleton,
  PageHeaderSkeleton,
  SectionTitleSkeleton,
} from '@/components/loading/skeleton-blocks';

/** Skeleton da Ficha do governo: o estado da conexão e o formulário da chave. */
export default function FnrhSettingsLoading() {
  return (
    <LoadingRegion label="Carregando a ficha do governo…" className="flex flex-col gap-8">
      <PageHeaderSkeleton title="w-56 sm:w-80" subtitle="w-80 max-w-full sm:w-[30rem]" />
      <CardSkeleton>
        <SectionTitleSkeleton title="w-48" hint="w-80 max-w-full" />
        <div className="grid gap-5 sm:grid-cols-2">
          {['w-24', 'w-32', 'w-40', 'w-28'].map((label, i) => (
            <FieldSkeleton key={i} label={label} />
          ))}
        </div>
        <ButtonSkeleton className="w-40" />
      </CardSkeleton>
    </LoadingRegion>
  );
}
