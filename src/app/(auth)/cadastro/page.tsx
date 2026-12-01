import type { Metadata } from 'next';

import { SignupForm } from './signup-form';

export const metadata: Metadata = {
  title: 'Criar conta',
  description: 'Crie a conta da sua pousada no Phzm Hotel e teste grátis por 30 dias.',
};

export default function SignupPage() {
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
      <SignupForm />
    </div>
  );
}
