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

const LINK_CLASS = 'font-medium text-primary underline underline-offset-4';

/** Versão dos termos anunciada (aviso prévio), mostrada junto da vigente para o aceite. */
export interface UpcomingTerms {
  version: string;
  /** `dd/MM/yyyy` em que passa a valer. */
  effectiveLabel: string;
}

export function SignupForm({ upcomingTerms = null }: { upcomingTerms?: UpcomingTerms | null }) {
  const [state, formAction, pending] = useActionState(signupAction, initialState);
  // Campos controlados: o reset automático do form (React 19) não apaga o que foi digitado.
  const [accepted, setAccepted] = useState(false);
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
      <div className="flex flex-col gap-1">
        <label className="flex min-h-11 cursor-pointer items-start gap-3 rounded-lg py-2.5">
          <input
            type="checkbox"
            name="acceptTerms"
            required
            checked={accepted}
            onChange={(event) => setAccepted(event.target.checked)}
            aria-invalid={errors.acceptTerms ? true : undefined}
            aria-describedby={errors.acceptTerms ? 'acceptTerms-error' : undefined}
            className="mt-0.5 size-5 shrink-0 cursor-pointer accent-primary"
          />
          <span className="text-[0.9375rem] leading-snug">
            Li e aceito os{' '}
            <Link href="/termos" target="_blank" rel="noopener noreferrer" className={LINK_CLASS}>
              Termos de uso
            </Link>{' '}
            e a{' '}
            <Link
              href="/privacidade"
              target="_blank"
              rel="noopener noreferrer"
              className={LINK_CLASS}
            >
              Política de privacidade
            </Link>
            {upcomingTerms ? (
              <>
                , e as novas versões dos{' '}
                <Link
                  href={`/termos/${upcomingTerms.version}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={LINK_CLASS}
                >
                  Termos
                </Link>{' '}
                e da{' '}
                <Link
                  href={`/privacidade/${upcomingTerms.version}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={LINK_CLASS}
                >
                  Política
                </Link>{' '}
                que valem a partir de {upcomingTerms.effectiveLabel}
              </>
            ) : null}
          </span>
        </label>
        {upcomingTerms ? (
          <input type="hidden" name="upcomingTermsVersion" value={upcomingTerms.version} />
        ) : null}
        {errors.acceptTerms ? (
          <p id="acceptTerms-error" role="alert" className="text-sm text-destructive">
            {errors.acceptTerms}
          </p>
        ) : null}
      </div>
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
