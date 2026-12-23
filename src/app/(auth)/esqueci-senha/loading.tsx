import { LoadingRegion, TextLine } from '@/components/loading/loading-region';
import { ButtonSkeleton, FieldSkeleton } from '@/components/loading/skeleton-blocks';
import { Skeleton } from '@/components/ui/skeleton';

/** Skeleton do "Esqueci minha senha": título, um campo e o botão. */
export default function ForgotPasswordLoading() {
  return (
    <LoadingRegion label="Carregando…" progress="page" className="flex flex-col gap-8">
      <div className="flex flex-col gap-2">
        <Skeleton className="h-9 w-64 rounded-lg sm:h-10" />
        <TextLine className="w-80 max-w-full" />
      </div>
      <div className="flex flex-col gap-6">
        <FieldSkeleton label="w-14" />
        <ButtonSkeleton className="h-12 w-full" />
      </div>
    </LoadingRegion>
  );
}
