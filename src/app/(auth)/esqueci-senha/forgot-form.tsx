'use client';

import { CircleCheck } from 'lucide-react';
import Link from 'next/link';
import { useActionState, useState } from 'react';

import { FormAlert } from '@/components/form/form-alert';
import { SubmitButton } from '@/components/form/submit-button';
import { TextField } from '@/components/form/text-field';
import { FieldGroup } from '@/components/ui/field';

import { type ForgotPasswordState, requestPasswordResetAction } from './actions';

export function ForgotPasswordForm() {
  const [state, formAction, pending] = useActionState(
    requestPasswordResetAction,
    {} as ForgotPasswordState,
  );
  // Controlado: o reset automático do form (React 19) não apaga o que foi digitado.
  const [email, setEmail] = useState('');

  return (
    <form action={formAction} noValidate className="flex flex-col gap-6">
      {state.error ? <FormAlert>{state.error}</FormAlert> : null}
      {state.done ? (
        <p
          role="status"
          className="flex items-start gap-2 rounded-lg bg-success-soft px-3.5 py-3 text-sm text-success"
        >
          <CircleCheck aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          {state.message} Confira a caixa de entrada e o spam. O link vale por 1 hora.
        </p>
      ) : null}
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
      </FieldGroup>
      <div className="flex flex-col gap-4">
        <SubmitButton pending={pending} pendingLabel="Enviando…" size="lg" className="w-full">
          Enviar link
        </SubmitButton>
        <p className="text-center text-sm text-muted-foreground">
          Lembrou a senha?{' '}
          <Link
            href="/entrar"
            className="inline-flex min-h-11 items-center font-medium text-primary underline-offset-4 hover:underline"
          >
            Voltar para entrar
          </Link>
        </p>
      </div>
    </form>
  );
}
