'use client';

import Link from 'next/link';
import { useActionState, useState } from 'react';

import { FormAlert } from '@/components/form/form-alert';
import { SubmitButton } from '@/components/form/submit-button';
import { TextField } from '@/components/form/text-field';
import { FieldGroup } from '@/components/ui/field';

import { type ResetPasswordState, resetPasswordAction } from './actions';

export function ResetPasswordForm({ token }: { token: string }) {
  const [state, formAction, pending] = useActionState(
    resetPasswordAction,
    {} as ResetPasswordState,
  );
  const [password, setPassword] = useState('');

  return (
    <form action={formAction} noValidate className="flex flex-col gap-6">
      {state.error ? (
        <FormAlert>
          {state.error}{' '}
          <Link href="/esqueci-senha" className="font-medium underline underline-offset-4">
            Pedir outro link
          </Link>
        </FormAlert>
      ) : null}
      <input type="hidden" name="token" value={token} />
      <FieldGroup>
        <TextField
          label="Senha nova"
          name="password"
          type="password"
          autoComplete="new-password"
          required
          minLength={10}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          error={state.fieldError}
          description="Mínimo de 10 caracteres."
        />
      </FieldGroup>
      <SubmitButton pending={pending} pendingLabel="Salvando…" size="lg" className="w-full">
        Salvar senha nova
      </SubmitButton>
    </form>
  );
}
