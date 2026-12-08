import { LoadingRegion } from '@/components/loading/loading-region';
import {
  ButtonSkeleton,
  CardSkeleton,
  FieldSkeleton,
  PageHeaderSkeleton,
  SectionTitleSkeleton,
} from '@/components/loading/skeleton-blocks';

/** Skeleton das Configurações: as seções do formulário (sinal e prazos, Pix, página). */
export default function SettingsLoading() {
  return (
    <LoadingRegion label="Carregando as configurações…" className="flex flex-col gap-8">
      <PageHeaderSkeleton title="w-56 sm:w-80" subtitle="w-80 max-w-full sm:w-[30rem]" />
      <div className="flex flex-col gap-8">
        {[
          { title: 'w-36', fields: 5 },
          { title: 'w-12', fields: 3 },
          { title: 'w-48', fields: 2 },
        ].map((section, i) => (
          <CardSkeleton key={i}>
            <SectionTitleSkeleton title={section.title} hint="w-72 max-w-full" />
            <div className="grid gap-5 sm:grid-cols-2">
              {Array.from({ length: section.fields }, (_, f) => (
                <FieldSkeleton key={f} label={f % 2 ? 'w-24' : 'w-36'} />
              ))}
            </div>
          </CardSkeleton>
        ))}
        <ButtonSkeleton className="w-44" />
      </div>
    </LoadingRegion>
  );
}
