'use client';

import Link from 'next/link';
import { useActionState, useState } from 'react';

import { FormAlert } from '@/components/form/form-alert';
import { BlockingOverlay } from '@/components/loading/blocking-overlay';
import { SubmitButton } from '@/components/form/submit-button';
import { TextField } from '@/components/form/text-field';
import { FieldGroup } from '@/components/ui/field';

import { type SignInState, signInAction } from './actions';

/**
 * `tenant`: slug do login do hotel (`/entrar/<slug>`); a action só o usa se o usuário for membro.
 * `signUp`: o convite ao teste grátis do Phzm, que não cabe na tela de login de um hotel.
 * `pendingScreen`: tela de carregamento (com a marca) por cima do login enquanto entra. O
 * `pending` dura até o painel chegar (o redirect da action traz a página); ela mesma entra
 * com atraso, então uma senha errada, que volta rápido, não chega a mostrá-la.
 */
export function SignInForm({
  next,
  tenant,
  signUp = true,
  pendingScreen,
}: {
  next?: string;
  tenant?: string;
  signUp?: boolean;
  pendingScreen?: React.ReactNode;
}) {
  const [state, formAction, pending] = useActionState(signInAction, { email: '' } as SignInState);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');

  return (
    <form action={formAction} noValidate className="flex flex-col gap-6">
      {pending && pendingScreen ? <BlockingOverlay>{pendingScreen}</BlockingOverlay> : null}
      {state.error ? <FormAlert>{state.error}</FormAlert> : null}
      {next ? <input type="hidden" name="next" value={next} /> : null}
      {tenant ? <input type="hidden" name="tenant" value={tenant} /> : null}
      <FieldGroup>
        <TextField
          label="E-mail"
          name="email"
          type="email"
          inputMode="email"
          autoComplete="email"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
        <TextField
          label="Senha"
          name="password"
          type="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </FieldGroup>
      <Link
        href="/esqueci-senha"
        className="-mt-3 inline-flex min-h-11 w-fit items-center text-sm font-medium text-primary underline-offset-4 hover:underline"
      >
        Esqueci minha senha
      </Link>
      <div className="flex flex-col gap-4">
        <SubmitButton pending={pending} pendingLabel="Entrando…" size="lg" className="w-full">
          Entrar
        </SubmitButton>
        {signUp ? (
          <p className="text-center text-sm text-muted-foreground">
            Ainda não tem conta?{' '}
            <Link
              href="/cadastro"
              className="font-medium text-primary underline-offset-4 hover:underline"
            >
              Começar teste grátis
            </Link>
          </p>
        ) : null}
      </div>
    </form>
  );
}
