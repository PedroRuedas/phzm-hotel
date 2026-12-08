'use client';

import { Trash2 } from 'lucide-react';

import { FormAlert } from '@/components/form/form-alert';
import { SubmitButton } from '@/components/form/submit-button';
import { TextareaField } from '@/components/form/textarea-field';
import { TextField } from '@/components/form/text-field';
import { useActionForm } from '@/components/form/use-action-form';
import { centsToInput } from '@/lib/money';

import { createRoomTypeAction, deleteRoomTypeAction, updateRoomTypeAction } from './actions';

export interface RoomTypeValues {
  id: string;
  name: string;
  description: string | null;
  basePrice: number;
  baseOccupancy: number;
  maxOccupancy: number;
  extraAdultPrice: number;
  extraChildPrice: number;
  childMaxAge: number;
}

const ROOM_TYPE_FIELDS = [
  'name',
  'basePrice',
  'baseOccupancy',
  'maxOccupancy',
  'extraAdultPrice',
  'extraChildPrice',
  'childMaxAge',
  'description',
];

/** Cria (sem `initial`) ou edita um tipo de quarto. Preços digitados em reais. */
export function RoomTypeForm({
  tenantSlug,
  initial,
  label,
}: {
  tenantSlug: string;
  initial?: RoomTypeValues;
  /** Nome acessível do formulário. */
  label: string;
}) {
  const action = initial ? updateRoomTypeAction : createRoomTypeAction;
  const { pending, fieldErrors, formAlert, formProps } = useActionForm(
    action.bind(null, tenantSlug),
    { resetOnSuccess: !initial, fields: ROOM_TYPE_FIELDS },
  );
  const money = (cents: number | undefined) =>
    cents === undefined ? undefined : centsToInput(cents);

  return (
    <form {...formProps} aria-label={label} className="flex flex-col gap-5">
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
      {initial ? <input type="hidden" name="id" value={initial.id} /> : null}
      <div className="grid gap-5 sm:grid-cols-2">
        <TextField
          label="Nome do tipo"
          name="name"
          autoComplete="off"
          defaultValue={initial?.name}
          error={fieldErrors.name}
          description="Como aparece no mapa e para o hóspede, ex.: Suíte Mar."
        />
        <TextField
          label="Diária base"
          name="basePrice"
          prefix="R$"
          inputMode="decimal"
          autoComplete="off"
          defaultValue={money(initial?.basePrice)}
          error={fieldErrors.basePrice}
          description="Preço da noite para a ocupação base, antes das regras."
        />
        <TextField
          label="Ocupação base"
          name="baseOccupancy"
          type="number"
          inputMode="numeric"
          min={1}
          max={50}
          defaultValue={initial?.baseOccupancy ?? 2}
          error={fieldErrors.baseOccupancy}
          description="Pessoas incluídas na diária base."
        />
        <TextField
          label="Ocupação máxima"
          name="maxOccupancy"
          type="number"
          inputMode="numeric"
          min={1}
          max={50}
          defaultValue={initial?.maxOccupancy}
          error={fieldErrors.maxOccupancy}
          description="Adultos e crianças somados."
        />
        <TextField
          label="Adulto extra por noite"
          name="extraAdultPrice"
          prefix="R$"
          inputMode="decimal"
          autoComplete="off"
          defaultValue={money(initial?.extraAdultPrice)}
          error={fieldErrors.extraAdultPrice}
          description="Opcional. Cobrado por adulto além da ocupação base."
        />
        <TextField
          label="Criança extra por noite"
          name="extraChildPrice"
          prefix="R$"
          inputMode="decimal"
          autoComplete="off"
          defaultValue={money(initial?.extraChildPrice)}
          error={fieldErrors.extraChildPrice}
          description="Opcional. Só quando as vagas da ocupação base acabam."
        />
        <TextField
          label="Idade máxima de criança"
          name="childMaxAge"
          type="number"
          inputMode="numeric"
          min={0}
          max={17}
          defaultValue={initial?.childMaxAge ?? 12}
          error={fieldErrors.childMaxAge}
        />
      </div>
      <TextareaField
        label="Descrição"
        name="description"
        defaultValue={initial?.description ?? undefined}
        error={fieldErrors.description}
        description="Opcional. Vista, cama, comodidades."
      />
      <SubmitButton pending={pending} pendingLabel="Salvando…" className="w-full sm:w-fit">
        {initial ? 'Salvar tipo' : 'Criar tipo'}
      </SubmitButton>
    </form>
  );
}

/** Exclui um tipo sem quartos nem regras; o serviço explica quando não pode. */
export function DeleteRoomTypeForm({
  tenantSlug,
  roomTypeId,
  name,
}: {
  tenantSlug: string;
  roomTypeId: string;
  name: string;
}) {
  const { pending, formAlert, formProps } = useActionForm(
    deleteRoomTypeAction.bind(null, tenantSlug),
  );
  return (
    <form {...formProps} aria-label={`Excluir ${name}`} className="flex flex-col gap-3">
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
      <input type="hidden" name="id" value={roomTypeId} />
      <SubmitButton
        pending={pending}
        pendingLabel="Excluindo…"
        aria-label={`Excluir tipo ${name}`}
        variant="destructive"
        className="w-full sm:w-fit"
      >
        <Trash2 aria-hidden="true" data-icon="inline-start" />
        Excluir tipo
      </SubmitButton>
    </form>
  );
}
