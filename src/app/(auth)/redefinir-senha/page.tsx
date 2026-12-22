import Link from 'next/link';
import type { Metadata } from 'next';

import { buttonVariants } from '@/components/ui/button';

import { ResetPasswordForm } from './reset-form';

export const metadata: Metadata = {
  title: 'Redefinir senha',
  description: 'Crie uma senha nova para a sua conta no Phzm Hotel.',
  robots: { index: false, follow: false },
  // O token está na URL: não vaza no Referer de links e recursos externos.
  referrer: 'no-referrer',
};

export default async function ResetPasswordPage({ searchParams }: PageProps<'/redefinir-senha'>) {
  const { token } = await searchParams;
  const value = typeof token === 'string' ? token.trim() : '';

  if (!value) {
    return (
      <div className="flex flex-col gap-8">
        <header className="flex flex-col gap-2">
          <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">
            Este link não vale mais
          </h1>
          <p className="text-base text-muted-foreground">
            O link de redefinição está incompleto ou vencido. Peça outro.
          </p>
        </header>
        <Link href="/esqueci-senha" className={buttonVariants({ size: 'lg', className: 'w-full' })}>
          Pedir outro link
        </Link>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-2">
        <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">Crie uma senha nova</h1>
        <p className="text-base text-muted-foreground">
          Depois de salvar, entre com a senha nova. Os outros aparelhos saem da conta.
        </p>
      </header>
      <ResetPasswordForm token={value} />
    </div>
  );
}
