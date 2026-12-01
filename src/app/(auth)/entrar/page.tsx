import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';

import { currentHomePath } from '@/server/auth/home-path';
import { safeNextPath } from '@/server/auth/page-guard';

import { SignInForm } from './sign-in-form';

export const metadata: Metadata = {
  title: 'Entrar',
  description: 'Entre na recepção da sua pousada no Phzm Hotel.',
};

export default async function SignInPage({ searchParams }: PageProps<'/entrar'>) {
  const { next } = await searchParams;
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
      <SignInForm next={nextPath} />
    </div>
  );
}
