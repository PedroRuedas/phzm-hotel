'use client';

import { RotateCw } from 'lucide-react';
import { type FormEvent, useState, useTransition } from 'react';

import { FormAlert } from '@/components/form/form-alert';
import { SubmitButton } from '@/components/form/submit-button';
import { TextField } from '@/components/form/text-field';
import { Button } from '@/components/ui/button';

import { retryPixAction, submitPayerAction, type PixActionResult } from '../../actions';

/** A chamada à action nem chegou ao servidor (ou a resposta não voltou). */
const OFFLINE = 'Sem conexão. Tente de novo.';

type Failure = Extract<PixActionResult, { ok: false }>;

/**
 * Reserva ainda sem Pix (link do balcão): o Mercado Pago pede o CPF de quem paga, e o e-mail
 * quando o cadastro não tem. Em sucesso, a action recarrega a página com o QR.
 */
export function PayerForm({
  tenantSlug,
  token,
  needsEmail,
}: {
  tenantSlug: string;
  token: string;
  needsEmail: boolean;
}) {
  const [pending, startTransition] = useTransition();
  const [failure, setFailure] = useState<Failure | null>(null);

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const text = (name: string) => String(form.get(name) ?? '').trim();
    startTransition(async () => {
      try {
        const result = await submitPayerAction(tenantSlug, token, {
          cpf: text('cpf'),
          ...(needsEmail ? { email: text('email') } : {}),
        });
        setFailure(result.ok ? null : result);
      } catch {
        setFailure({ ok: false, error: OFFLINE });
      }
    });
  }

  const fieldErrors = failure?.fieldErrors ?? {};
  const showAlert = failure && Object.keys(fieldErrors).length === 0;

  return (
    <form
      aria-label="Dados para o Pix"
      onSubmit={onSubmit}
      noValidate
      className="flex flex-col gap-4 border-t border-border pt-5"
    >
      <p className="text-[0.9375rem] leading-relaxed">
        Para gerar o QR do Pix, o Mercado Pago pede o CPF de quem vai pagar.
      </p>
      {showAlert ? <FormAlert>{failure.error}</FormAlert> : null}
      <TextField
        label="CPF de quem paga"
        name="cpf"
        inputMode="numeric"
        autoComplete="off"
        required
        maxLength={14}
        placeholder="000.000.000-00"
        description="Fica guardado com o hotel, protegido, só para este pagamento."
        error={fieldErrors.cpf}
      />
      {needsEmail ? (
        <TextField
          label="E-mail"
          name="email"
          type="email"
          inputMode="email"
          autoComplete="email"
          required
          maxLength={254}
          description="O Mercado Pago manda o comprovante para ele."
          error={fieldErrors.email}
        />
      ) : null}
      <SubmitButton pending={pending} pendingLabel="Gerando o Pix..." size="lg" className="w-full">
        Gerar o Pix
      </SubmitButton>
    </form>
  );
}

/** "Tentar de novo" depois de uma falha do Mercado Pago; em sucesso, a página volta com o QR. */
export function RetryPixButton({ tenantSlug, token }: { tenantSlug: string; token: string }) {
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  function retry() {
    startTransition(async () => {
      try {
        const result = await retryPixAction(tenantSlug, token);
        setError(result.ok ? null : result.error);
      } catch {
        setError(OFFLINE);
      }
    });
  }

  return (
    <div className="flex flex-col gap-3">
      {error ? <FormAlert>{error}</FormAlert> : null}
      <Button
        type="button"
        size="lg"
        onClick={retry}
        disabled={pending}
        aria-disabled={pending}
        className="w-full sm:w-auto"
      >
        <RotateCw
          aria-hidden="true"
          className={pending ? 'animate-spin motion-reduce:animate-none' : undefined}
        />
        {pending ? 'Gerando o Pix...' : 'Tentar de novo'}
      </Button>
    </div>
  );
}
