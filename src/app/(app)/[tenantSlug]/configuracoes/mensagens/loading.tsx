import { LoadingRegion } from '@/components/loading/loading-region';
import {
  ButtonSkeleton,
  CardSkeleton,
  FieldSkeleton,
  PageHeaderSkeleton,
  SectionTitleSkeleton,
} from '@/components/loading/skeleton-blocks';

/** Skeleton de Mensagens: o estado do WhatsApp, o lembrete, a avaliação e a prévia. */
export default function MessagesSettingsLoading() {
  return (
    <LoadingRegion label="Carregando as mensagens…" className="flex flex-col gap-8">
      <PageHeaderSkeleton title="w-48 sm:w-64" subtitle="w-80 max-w-full sm:w-[30rem]" />
      <CardSkeleton>
        <SectionTitleSkeleton title="w-44" hint="w-72 max-w-full" />
      </CardSkeleton>
      {[2, 1].map((fields, i) => (
        <CardSkeleton key={i}>
          <SectionTitleSkeleton title={i ? 'w-48' : 'w-52'} hint="w-80 max-w-full" />
          <div className="grid gap-5 sm:grid-cols-2">
            {Array.from({ length: fields }, (_, f) => (
              <FieldSkeleton key={f} label={f % 2 ? 'w-24' : 'w-36'} />
            ))}
          </div>
        </CardSkeleton>
      ))}
      <ButtonSkeleton className="w-40" />
    </LoadingRegion>
  );
}
