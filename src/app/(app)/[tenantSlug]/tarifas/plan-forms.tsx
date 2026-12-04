'use client';

import { CheckboxField } from '@/components/form/checkbox-field';
import { FormAlert } from '@/components/form/form-alert';
import { SelectField } from '@/components/form/select-field';
import { SubmitButton } from '@/components/form/submit-button';
import { TextField } from '@/components/form/text-field';
import { useActionForm } from '@/components/form/use-action-form';

import { createRatePlanAction, updateRatePlanAction } from './actions';

export interface RatePlanValues {
  id: string;
  name: string;
  discountPct: number;
  policyKind: string;
  active: boolean;
  publicVisible: boolean;
}

/** Cria (sem `initial`) ou edita um plano tarifário do tipo. */
export function RatePlanForm({
  tenantSlug,
  roomTypeId,
  policyOptions,
  initial,
  label,
}: {
  tenantSlug: string;
  roomTypeId: string;
  policyOptions: ReadonlyArray<{ value: string; label: string }>;
  initial?: RatePlanValues;
  label: string;
}) {
  const action = initial ? updateRatePlanAction : createRatePlanAction;
  const { pending, fieldErrors, formError, formProps } = useActionForm(
    action.bind(null, tenantSlug),
    { resetOnSuccess: !initial },
  );
  return (
    <form {...formProps} aria-label={label} className="flex flex-col gap-5">
      {formError && Object.keys(fieldErrors).length === 0 ? (
        <FormAlert>{formError}</FormAlert>
      ) : null}
      {initial ? (
        <input type="hidden" name="id" value={initial.id} />
      ) : (
        <input type="hidden" name="roomTypeId" value={roomTypeId} />
      )}
      <div className="grid gap-5 sm:grid-cols-2">
        <TextField
          label="Nome do plano"
          name="name"
          autoComplete="off"
          defaultValue={initial?.name}
          error={fieldErrors.name}
        />
        <TextField
          label="Desconto (%)"
          name="discountPct"
          type="number"
          inputMode="numeric"
          min={0}
          max={100}
          defaultValue={initial?.discountPct ?? 0}
          error={fieldErrors.discountPct}
          description="Sobre o preço de cada noite."
        />
        <div className="sm:col-span-2">
          <SelectField
            label="Política de cancelamento"
            name="policy"
            options={policyOptions}
            defaultValue={initial?.policyKind ?? 'FLEXIBLE'}
            error={fieldErrors.cancellationPolicy}
          />
        </div>
      </div>
      <div className="flex flex-col sm:flex-row sm:gap-8">
        <CheckboxField
          name="active"
          label="Ativo"
          description="Plano inativo não é oferecido em reservas novas."
          defaultChecked={initial?.active ?? true}
        />
        <CheckboxField
          name="publicVisible"
          label="Visível no site"
          description="Aparece para o hóspede na reserva online."
          defaultChecked={initial?.publicVisible ?? true}
        />
      </div>
      <SubmitButton pending={pending} pendingLabel="Salvando…" className="w-full sm:w-fit">
        {initial ? 'Salvar plano' : 'Criar plano'}
      </SubmitButton>
    </form>
  );
}
