import { CircleCheck } from 'lucide-react';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';

import { BrandLoadingScreen } from '@/components/loading/brand-loading-screen';
import { currentHomePath } from '@/server/auth/home-path';
import { safeNextPath } from '@/server/auth/page-guard';

import { SignInForm } from './sign-in-form';

export const metadata: Metadata = {
  title: 'Entrar',
  description: 'Entre na recepção da sua pousada no Phzm Hotel.',
  robots: { index: false, follow: false },
};

export default async function SignInPage({ searchParams }: PageProps<'/entrar'>) {
  const { next, 'conta-criada': accountCreated, senha } = await searchParams;
  const nextPath = safeNextPath(next) ?? undefined;

  // Já com sessão: não pede login de novo.
  const home = await currentHomePath(await headers());
  if (home) redirect(nextPath ?? home);

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-2">
        <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">Bem-vindo de volta</h1>
        <p className="text-base text-muted-foreground">Entre para abrir a recepção do dia.</p>
      </header>
      {accountCreated === '1' ? (
        <p
          role="status"
          className="flex items-start gap-2 rounded-lg bg-success-soft px-3.5 py-3 text-sm text-success"
        >
          <CircleCheck aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          Sua conta foi criada. Entre com seu e-mail e senha para abrir a recepção.
        </p>
      ) : null}
      {senha === 'redefinida' ? (
        <p
          role="status"
          className="flex items-start gap-2 rounded-lg bg-success-soft px-3.5 py-3 text-sm text-success"
        >
          <CircleCheck aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          Senha nova salva. Entre com ela.
        </p>
      ) : null}
      <SignInForm
        next={nextPath}
        pendingScreen={<BrandLoadingScreen brand={null} overlay label="Abrindo a recepção…" />}
      />
    </div>
  );
}
