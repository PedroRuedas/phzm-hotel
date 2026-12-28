import { LoadingRegion, TextLine } from '@/components/loading/loading-region';
import { ButtonSkeleton, FieldSkeleton } from '@/components/loading/skeleton-blocks';
import { Skeleton } from '@/components/ui/skeleton';

/** Skeleton do "Redefinir senha": título, o campo da senha nova e o botão. */
export default function ResetPasswordLoading() {
  return (
    <LoadingRegion label="Carregando…" progress="page" className="flex flex-col gap-8">
      <div className="flex flex-col gap-2">
        <Skeleton className="h-9 w-64 rounded-lg sm:h-10" />
        <TextLine className="w-80 max-w-full" />
      </div>
      <div className="flex flex-col gap-6">
        <FieldSkeleton label="w-24" />
        <ButtonSkeleton className="h-12 w-full" />
      </div>
    </LoadingRegion>
  );
}
