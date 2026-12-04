'use client';

import { Trash2 } from 'lucide-react';

import { FormAlert } from '@/components/form/form-alert';
import { SubmitButton } from '@/components/form/submit-button';
import { TextField } from '@/components/form/text-field';
import { useActionForm } from '@/components/form/use-action-form';

import { addHolidayAction, removeHolidayAction } from './actions';

export function AddHolidayForm({ tenantSlug }: { tenantSlug: string }) {
  const { pending, fieldErrors, formAlert, formProps } = useActionForm(
    addHolidayAction.bind(null, tenantSlug),
    { resetOnSuccess: true, fields: ['date', 'name'] },
  );
  return (
    <form {...formProps} aria-label="Novo feriado local" className="flex flex-col gap-4">
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
      <div className="grid gap-4 sm:grid-cols-[12rem_minmax(0,1fr)]">
        <TextField label="Data" name="date" type="date" error={fieldErrors.date} />
        <TextField
          label="Nome do feriado"
          name="name"
          autoComplete="off"
          error={fieldErrors.name}
          description="Ex.: aniversário da cidade, padroeiro."
        />
      </div>
      <SubmitButton
        pending={pending}
        pendingLabel="Adicionando…"
        variant="outline"
        className="w-full sm:w-fit"
      >
        Adicionar feriado
      </SubmitButton>
    </form>
  );
}

export function RemoveHolidayForm({
  tenantSlug,
  holidayId,
  name,
  label,
}: {
  tenantSlug: string;
  holidayId: string;
  name: string;
  /** Nome acessível do botão: data e nome, ex.: "13/06/2030, Santo Antônio". */
  label: string;
}) {
  const { pending, formAlert, formProps } = useActionForm(
    removeHolidayAction.bind(null, tenantSlug),
  );
  return (
    <form {...formProps} aria-label={`Remover feriado ${name}`} className="flex flex-col gap-2">
      <input type="hidden" name="id" value={holidayId} />
      <SubmitButton
        pending={pending}
        pendingLabel="Removendo…"
        aria-label={`Remover feriado ${label}`}
        variant="ghost"
        className="text-destructive hover:text-destructive"
      >
        <Trash2 aria-hidden="true" data-icon="inline-start" />
        Remover
      </SubmitButton>
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
    </form>
  );
}
