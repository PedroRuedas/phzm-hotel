import { LoadingRegion, TextLine } from '@/components/loading/loading-region';
import {
  ButtonSkeleton,
  CardSkeleton,
  FieldSkeleton,
  PageHeaderSkeleton,
} from '@/components/loading/skeleton-blocks';

export default function AuditoriaLoading() {
  return (
    <LoadingRegion label="Carregando a auditoria…" className="flex flex-col gap-8">
      <PageHeaderSkeleton title="w-40 sm:w-52" />
      <div className="grid gap-4 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
        <FieldSkeleton />
        <FieldSkeleton />
        <ButtonSkeleton />
      </div>
      <CardSkeleton>
        {Array.from({ length: 6 }, (_, i) => (
          <div key={i} className="grid gap-2 border-b border-border pb-3 md:grid-cols-4">
            <TextLine className="w-32" />
            <TextLine className="w-24" />
            <TextLine className="w-32" />
            <TextLine className="w-20" />
          </div>
        ))}
      </CardSkeleton>
      <ButtonSkeleton />
    </LoadingRegion>
  );
}
