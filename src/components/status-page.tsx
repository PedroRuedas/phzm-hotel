import Link from 'next/link';

import { BrandMark } from '@/components/brand/brand-mark';
import { Button } from '@/components/ui/button';

/** Página de status no tom da marca: título em serifa e ações de recuperação. */
export function StatusPage({
  code,
  title,
  children,
  action = { href: '/', label: 'Voltar ao início' },
  onRetry,
}: {
  code: string;
  title: string;
  children: React.ReactNode;
  action?: { href: string; label: string };
  onRetry?: () => void;
}) {
  return (
    <main className="flex min-h-[100dvh] flex-col px-4 py-8 sm:px-8">
      <Link href="/" className="w-fit rounded-lg">
        <BrandMark />
      </Link>
      <div className="mx-auto flex w-full max-w-lg flex-1 flex-col justify-center gap-5 py-16">
        <p className="text-sm font-medium text-muted-foreground">Erro {code}</p>
        <h1 className="text-4xl font-semibold tracking-tight">{title}</h1>
        <div className="text-base leading-relaxed text-muted-foreground">{children}</div>
        <div className="flex flex-col gap-3 sm:flex-row">
          {onRetry ? (
            <Button type="button" onClick={onRetry}>
              Tentar novamente
            </Button>
          ) : null}
          <Button asChild variant={onRetry ? 'outline' : 'default'} className="w-full sm:w-fit">
            <Link href={action.href}>{action.label}</Link>
          </Button>
        </div>
      </div>
    </main>
  );
}
