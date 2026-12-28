'use client';

import { RotateCcw, Send } from 'lucide-react';

import { FormAlert } from '@/components/form/form-alert';
import { SubmitButton } from '@/components/form/submit-button';
import { TextareaField } from '@/components/form/textarea-field';
import { useActionForm } from '@/components/form/use-action-form';

import {
  cancelFnrhSubmissionAction,
  excludeFnrhGuestAction,
  resubmitFnrhAction,
  submitFnrhAction,
} from './actions';

const SUMMARY =
  'inline-flex min-h-11 w-fit cursor-pointer items-center rounded-lg px-2 text-sm font-medium underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-ring';

/** "Enviar ao governo": cria ou reativa os envios da reserva. */
export function SubmitFnrhForm({
  tenantSlug,
  reservationId,
}: {
  tenantSlug: string;
  reservationId: string;
}) {
  const { pending, formAlert, formProps } = useActionForm(submitFnrhAction.bind(null, tenantSlug));
  return (
    <form {...formProps} aria-label="Enviar ao governo" className="flex flex-col gap-2">
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
      <input type="hidden" name="reservationId" value={reservationId} />
      <SubmitButton pending={pending} pendingLabel="Pondo na fila..." className="min-h-11 w-fit">
        <Send aria-hidden="true" />
        Enviar ao governo
      </SubmitButton>
    </form>
  );
}

/** "Reenviar" um envio com erro. */
export function ResubmitFnrhForm({
  tenantSlug,
  submissionId,
  label,
}: {
  tenantSlug: string;
  submissionId: string;
  /** Nome acessível do formulário ("Reenviar a ficha de Ana"). */
  label: string;
}) {
  const { pending, formAlert, formProps } = useActionForm(
    resubmitFnrhAction.bind(null, tenantSlug),
  );
  return (
    <form {...formProps} aria-label={label} className="flex flex-col gap-2">
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
      <input type="hidden" name="submissionId" value={submissionId} />
      <SubmitButton
        pending={pending}
        pendingLabel="Reenviando..."
        variant="outline"
        className="min-h-11 w-fit"
      >
        <RotateCcw aria-hidden="true" />
        Reenviar
      </SubmitButton>
    </form>
  );
}

/** "Não enviar": cancela um envio que ainda não foi, com o motivo. */
export function CancelFnrhForm({
  tenantSlug,
  submissionId,
  label,
}: {
  tenantSlug: string;
  submissionId: string;
  label: string;
}) {
  const { pending, fieldErrors, formAlert, formProps } = useActionForm(
    cancelFnrhSubmissionAction.bind(null, tenantSlug),
    { fields: ['reason'] },
  );
  return (
    <details className="w-full">
      <summary className={SUMMARY}>Não enviar</summary>
      <form {...formProps} aria-label={label} className="flex max-w-sm flex-col gap-3 py-2">
        {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
        <input type="hidden" name="submissionId" value={submissionId} />
        <TextareaField
          label="Motivo para não enviar"
          name="reason"
          maxLength={200}
          required
          description="Fica registrado na reserva. De 3 a 200 caracteres."
          error={fieldErrors.reason}
        />
        <SubmitButton
          pending={pending}
          pendingLabel="Cancelando..."
          variant="destructive"
          className="min-h-11 w-fit"
        >
          Confirmar: não enviar
        </SubmitButton>
      </form>
    </details>
  );
}

/** "Não enviar este hóspede ao governo": tira o acompanhante do envio, com o motivo. */
export function ExcludeFnrhGuestForm({
  tenantSlug,
  reservationId,
  guestId,
  firstName,
}: {
  tenantSlug: string;
  reservationId: string;
  guestId: string;
  firstName: string;
}) {
  const { pending, fieldErrors, formAlert, formProps } = useActionForm(
    excludeFnrhGuestAction.bind(null, tenantSlug),
    { fields: ['reason'] },
  );
  return (
    <details className="w-full">
      <summary className={SUMMARY}>Não enviar este hóspede ao governo</summary>
      <form
        {...formProps}
        aria-label={`Não enviar ${firstName || 'este hóspede'} ao governo`}
        className="flex max-w-sm flex-col gap-3 py-2"
      >
        {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
        <input type="hidden" name="reservationId" value={reservationId} />
        <input type="hidden" name="guestId" value={guestId} />
        <TextareaField
          label="Motivo"
          name="reason"
          maxLength={200}
          required
          description="Por exemplo: criança de colo sem documento. De 3 a 200 caracteres."
          error={fieldErrors.reason}
        />
        <SubmitButton
          pending={pending}
          pendingLabel="Salvando..."
          variant="destructive"
          className="min-h-11 w-fit"
        >
          Confirmar: não enviar
        </SubmitButton>
      </form>
    </details>
  );
}
