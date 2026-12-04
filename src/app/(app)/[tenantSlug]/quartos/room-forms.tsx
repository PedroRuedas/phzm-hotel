'use client';

import { FormAlert } from '@/components/form/form-alert';
import { SelectField } from '@/components/form/select-field';
import { SubmitButton } from '@/components/form/submit-button';
import { TextField } from '@/components/form/text-field';
import { useActionForm } from '@/components/form/use-action-form';

import { createRoomAction, setRoomActiveAction, updateRoomAction } from './actions';

export interface RoomValues {
  id: string;
  name: string;
  floor: string | null;
  roomTypeId: string;
  sortOrder: number;
  active: boolean;
}

/** Adiciona um quarto ao tipo; limpa o campo para o próximo ("101", "102"…). */
export function AddRoomForm({
  tenantSlug,
  roomTypeId,
  typeName,
}: {
  tenantSlug: string;
  roomTypeId: string;
  typeName: string;
}) {
  const { pending, fieldErrors, formError, formProps } = useActionForm(
    createRoomAction.bind(null, tenantSlug),
    { resetOnSuccess: true },
  );
  return (
    <form
      {...formProps}
      aria-label={`Adicionar quarto em ${typeName}`}
      className="flex flex-col gap-4"
    >
      {formError && Object.keys(fieldErrors).length === 0 ? (
        <FormAlert>{formError}</FormAlert>
      ) : null}
      <input type="hidden" name="roomTypeId" value={roomTypeId} />
      <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_10rem_auto] sm:items-start">
        <TextField label="Nome do quarto" name="name" autoComplete="off" error={fieldErrors.name} />
        <TextField
          label="Andar"
          name="floor"
          autoComplete="off"
          error={fieldErrors.floor}
          description="Opcional."
        />
        {/* O rótulo invisível alinha o botão com os campos no desktop. */}
        <div className="flex flex-col gap-2">
          <span aria-hidden="true" className="hidden text-sm leading-snug sm:block">
            &nbsp;
          </span>
          <SubmitButton pending={pending} pendingLabel="Adicionando…" variant="outline">
            Adicionar quarto
          </SubmitButton>
        </div>
      </div>
    </form>
  );
}

export function EditRoomForm({
  tenantSlug,
  room,
  types,
}: {
  tenantSlug: string;
  room: RoomValues;
  types: ReadonlyArray<{ value: string; label: string }>;
}) {
  const { pending, fieldErrors, formError, formProps } = useActionForm(
    updateRoomAction.bind(null, tenantSlug),
  );
  return (
    <form {...formProps} aria-label={`Editar quarto ${room.name}`} className="flex flex-col gap-4">
      {formError && Object.keys(fieldErrors).length === 0 ? (
        <FormAlert>{formError}</FormAlert>
      ) : null}
      <input type="hidden" name="id" value={room.id} />
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField
          label="Nome do quarto"
          name="name"
          autoComplete="off"
          defaultValue={room.name}
          error={fieldErrors.name}
        />
        <TextField
          label="Andar"
          name="floor"
          autoComplete="off"
          defaultValue={room.floor ?? ''}
          error={fieldErrors.floor}
        />
        <SelectField
          label="Tipo"
          name="roomTypeId"
          options={types}
          defaultValue={room.roomTypeId}
          error={fieldErrors.roomTypeId}
        />
        <TextField
          label="Ordem no mapa"
          name="sortOrder"
          type="number"
          inputMode="numeric"
          min={0}
          defaultValue={room.sortOrder}
          error={fieldErrors.sortOrder}
          description="Menor aparece primeiro."
        />
      </div>
      <SubmitButton pending={pending} pendingLabel="Salvando…" className="w-full sm:w-fit">
        Salvar quarto
      </SubmitButton>
    </form>
  );
}

/** Desativa (fica fora do mapa e das vendas) ou reativa um quarto. */
export function RoomActiveForm({ tenantSlug, room }: { tenantSlug: string; room: RoomValues }) {
  const { pending, formError, formProps } = useActionForm(
    setRoomActiveAction.bind(null, tenantSlug),
  );
  return (
    <form
      {...formProps}
      aria-label={`${room.active ? 'Desativar' : 'Reativar'} quarto ${room.name}`}
      className="flex flex-col gap-3"
    >
      {formError ? <FormAlert>{formError}</FormAlert> : null}
      <input type="hidden" name="id" value={room.id} />
      <input type="hidden" name="active" value={room.active ? 'false' : 'true'} />
      <SubmitButton
        pending={pending}
        pendingLabel={room.active ? 'Desativando…' : 'Reativando…'}
        variant="outline"
        className="w-full sm:w-fit"
      >
        {room.active ? 'Desativar quarto' : 'Reativar quarto'}
      </SubmitButton>
    </form>
  );
}
