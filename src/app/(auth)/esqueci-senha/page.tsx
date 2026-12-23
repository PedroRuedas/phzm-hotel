import type { Metadata } from 'next';

import { ForgotPasswordForm } from './forgot-form';

export const metadata: Metadata = {
  title: 'Esqueci minha senha',
  description: 'Receba por e-mail um link para criar uma senha nova no Phzm Hotel.',
  robots: { index: false, follow: false },
};

export default function ForgotPasswordPage() {
  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-2">
        <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">Esqueci minha senha</h1>
        <p className="text-base text-muted-foreground">
          Informe o e-mail da sua conta. Enviamos um link para criar uma senha nova.
        </p>
      </header>
      <ForgotPasswordForm />
    </div>
  );
}
