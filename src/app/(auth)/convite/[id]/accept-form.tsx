'use client';

import { useActionState, useState } from 'react';

import { FormAlert } from '@/components/form/form-alert';
import { SubmitButton } from '@/components/form/submit-button';
import { TextField } from '@/components/form/text-field';
import { FieldGroup } from '@/components/ui/field';

import { type AcceptState, acceptInviteAction } from './actions';

export function AcceptForm({
  invitationId,
  email,
  mode,
}: {
  invitationId: string;
  email: string;
  mode: 'accept' | 'signin' | 'signup';
}) {
  const [state, formAction, pending] = useActionState(acceptInviteAction.bind(null, invitationId), {
    fieldErrors: {},
  } as AcceptState);
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');

  const submitLabel =
    mode === 'signup'
      ? 'Criar conta e aceitar'
      : mode === 'signin'
        ? 'Entrar e aceitar'
        : 'Aceitar convite';

  return (
    <form action={formAction} noValidate className="flex flex-col gap-6">
      <input type="hidden" name="mode" value={mode} />
      {state.formError ? <FormAlert>{state.formError}</FormAlert> : null}
      {mode !== 'accept' ? (
        <FieldGroup>
          <TextField
            label="E-mail"
            name="email-display"
            type="email"
            value={email}
            readOnly
            disabled
          />
          {mode === 'signup' ? (
            <TextField
              label="Seu nome"
              name="name"
              autoComplete="name"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              error={state.fieldErrors.name}
            />
          ) : null}
          <TextField
            label={mode === 'signup' ? 'Crie uma senha' : 'Senha'}
            name="password"
            type="password"
            autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            error={state.fieldErrors.password}
            description={mode === 'signup' ? 'Mínimo de 10 caracteres.' : undefined}
          />
        </FieldGroup>
      ) : null}
      <SubmitButton
        pending={pending}
        pendingLabel="Entrando na equipe…"
        size="lg"
        className="w-full"
      >
        {submitLabel}
      </SubmitButton>
    </form>
  );
}
