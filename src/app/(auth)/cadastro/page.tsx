import type { Metadata } from 'next';
import { connection } from 'next/server';

import { formatLegalDate } from '@/components/legal/legal-document';
import { upcomingTermsVersion } from '@/modules/billing/terms';

import { SignupForm } from './signup-form';

export const metadata: Metadata = {
  title: 'Criar conta',
  description: 'Crie a conta da sua pousada no Phzm Hotel e teste grátis por 30 dias.',
};

export default async function SignupPage() {
  // A versão anunciada depende da hora: a página não pode ser pré-renderizada no build.
  await connection();
  const upcoming = upcomingTermsVersion(new Date());
  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-2">
        <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">
          Abra as portas da sua pousada
        </h1>
        <p className="text-base text-muted-foreground">
          30 dias grátis, sem cartão. Em dois minutos a recepção está pronta.
        </p>
      </header>
      <SignupForm
        upcomingTerms={
          upcoming
            ? { version: upcoming.version, effectiveLabel: formatLegalDate(upcoming.effectiveAt) }
            : null
        }
      />
    </div>
  );
}
