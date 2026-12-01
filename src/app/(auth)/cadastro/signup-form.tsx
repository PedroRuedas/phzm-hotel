'use client';

import Link from 'next/link';
import { useActionState, useState } from 'react';

import { FormAlert } from '@/components/form/form-alert';
import { SubmitButton } from '@/components/form/submit-button';
import { TextField } from '@/components/form/text-field';
import { FieldGroup } from '@/components/ui/field';
import { slugify } from '@/modules/tenants/slug';

import { type SignupState, signupAction } from './actions';

const initialState: SignupState = { fieldErrors: {} };

export function SignupForm() {
  const [state, formAction, pending] = useActionState(signupAction, initialState);
  // Campos controlados: o reset automático do form (React 19) não apaga o que foi digitado.
  const [values, setValues] = useState({
    ownerName: '',
    email: '',
    password: '',
    hotelName: '',
    slug: '',
  });
  const set = (field: keyof typeof values) => (event: React.ChangeEvent<HTMLInputElement>) =>
    setValues((v) => ({ ...v, [field]: event.target.value }));

  const previewSlug = slugify(values.slug || values.hotelName);
  const errors = state.fieldErrors;

  return (
    <form action={formAction} noValidate className="flex flex-col gap-6">
      {state.formError ? <FormAlert>{state.formError}</FormAlert> : null}
      <FieldGroup>
        <TextField
          label="Seu nome"
          name="ownerName"
          autoComplete="name"
          required
          value={values.ownerName}
          onChange={set('ownerName')}
          error={errors.ownerName}
        />
        <TextField
          label="E-mail"
          name="email"
          type="email"
          inputMode="email"
          autoComplete="email"
          required
          value={values.email}
          onChange={set('email')}
          error={errors.email}
        />
        <TextField
          label="Senha"
          name="password"
          type="password"
          autoComplete="new-password"
          required
          minLength={10}
          value={values.password}
          onChange={set('password')}
          error={errors.password}
          description="Mínimo de 10 caracteres."
        />
        <TextField
          label="Nome da pousada"
          name="hotelName"
          autoComplete="organization"
          required
          value={values.hotelName}
          onChange={set('hotelName')}
          error={errors.hotelName}
        />
        <TextField
          label="Endereço da página (opcional)"
          name="slug"
          prefix="phzm.com.br/"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          placeholder={slugify(values.hotelName) || 'sua-pousada'}
          value={values.slug}
          onChange={set('slug')}
          error={errors.slug}
          description={
            <>
              Sua página de reservas:{' '}
              <output className="font-medium text-foreground" aria-live="polite">
                phzm.com.br/{previewSlug || 'sua-pousada'}
              </output>
            </>
          }
        />
      </FieldGroup>
      <div className="flex flex-col gap-4">
        <SubmitButton
          pending={pending}
          pendingLabel="Criando sua conta…"
          size="lg"
          className="w-full"
        >
          Criar minha conta
        </SubmitButton>
        <p className="text-center text-sm text-muted-foreground">
          Já tem conta?{' '}
          <Link
            href="/entrar"
            className="font-medium text-primary underline-offset-4 hover:underline"
          >
            Entrar
          </Link>
        </p>
      </div>
    </form>
  );
}
