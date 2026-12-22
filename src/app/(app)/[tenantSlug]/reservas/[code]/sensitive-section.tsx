'use client';

import { CircleCheck, CircleDashed, Eye, EyeOff, Pencil, Trash2 } from 'lucide-react';
import { startTransition, useActionState, useState } from 'react';

import { CheckboxField } from '@/components/form/checkbox-field';
import { FormAlert } from '@/components/form/form-alert';
import { SelectField } from '@/components/form/select-field';
import { SubmitButton } from '@/components/form/submit-button';
import { useActionForm } from '@/components/form/use-action-form';
import { Button } from '@/components/ui/button';
import { activeOptions, type DomainOption, labelOf } from '@/modules/guests/fnrh-domains';
import type { GuestFichaView } from '@/modules/guests/ficha';
import type { SensitiveView } from '@/modules/guests/sensitive';

import { deleteSensitiveAction, revealSensitiveAction, saveSensitiveAction } from './actions';
import type { FichaContext } from './guest-ficha-form';

/** Os campos do formulário que mostram o próprio erro (os do `sensitive-action`). */
const SENSITIVE_FORM_FIELDS = ['guestAsked', 'race', 'disability', 'disabilityType'];

const CONSENTED_BY: Record<SensitiveView['consentedBy'], string> = {
  SELF: 'pelo próprio hóspede',
  GUARDIAN: 'pelo responsável',
  DESK: 'na recepção, a pedido do hóspede',
};

function options(list: readonly DomainOption[]) {
  return [
    { value: '', label: 'Não informado' },
    ...activeOptions(list).map((o) => ({ value: o.code, label: o.label })),
  ];
}

function SensitiveForm({
  context,
  guest,
  initial,
  onDone,
}: {
  context: FichaContext;
  guest: GuestFichaView;
  initial: SensitiveView | null;
  onDone: () => void;
}) {
  const { pending, fieldErrors, formAlert, formProps } = useActionForm(
    saveSensitiveAction.bind(null, context.tenantSlug),
    { fields: SENSITIVE_FORM_FIELDS, onSuccess: onDone },
  );
  const [disability, setDisability] = useState(initial?.disability ?? '');
  const { domains } = context;

  return (
    <form {...formProps} aria-label="Dados opcionais" className="flex flex-col gap-4">
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
      <input type="hidden" name="reservationId" value={context.reservationId} />
      <input type="hidden" name="guestId" value={guest.guestId} />
      <SelectField
        label="Raça ou cor"
        name="race"
        defaultValue={initial?.race ?? ''}
        options={options(domains['pessoas/racas'])}
        error={fieldErrors.race}
      />
      <SelectField
        label="Tem alguma deficiência?"
        name="disability"
        value={disability}
        onChange={(e) => setDisability(e.currentTarget.value)}
        options={options(domains['pessoas/opcao_deficiencia'])}
        error={fieldErrors.disability}
      />
      {disability === 'SIM' ? (
        <SelectField
          label="Tipo de deficiência"
          name="disabilityType"
          defaultValue={initial?.disabilityType ?? ''}
          options={[
            { value: '', label: 'Escolha o tipo' },
            ...activeOptions(domains['pessoas/tipos_deficiencia']).map((o) => ({
              value: o.code,
              label: o.label,
            })),
          ]}
          error={fieldErrors.disabilityType}
        />
      ) : null}
      <div className="flex flex-col gap-1">
        <CheckboxField
          name="guestAsked"
          label="O hóspede pediu para informar"
          description="Só preencha se o próprio hóspede quiser. É opcional."
          aria-invalid={fieldErrors.guestAsked ? true : undefined}
        />
        {fieldErrors.guestAsked ? (
          <p className="text-sm text-destructive" role="alert">
            {fieldErrors.guestAsked}
          </p>
        ) : null}
      </div>
      <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" className="min-h-11" onClick={onDone}>
          Voltar
        </Button>
        <SubmitButton pending={pending} pendingLabel="Salvando...">
          Salvar dados opcionais
        </SubmitButton>
      </div>
    </form>
  );
}

function DeleteSensitiveForm({
  context,
  guest,
  onDone,
}: {
  context: FichaContext;
  guest: GuestFichaView;
  onDone: () => void;
}) {
  const { pending, formAlert, formProps } = useActionForm(
    deleteSensitiveAction.bind(null, context.tenantSlug),
    { onSuccess: onDone },
  );
  return (
    <form {...formProps} aria-label="Remover dados opcionais" className="flex flex-col gap-3">
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
      <input type="hidden" name="reservationId" value={context.reservationId} />
      <input type="hidden" name="guestId" value={guest.guestId} />
      <p className="text-sm">Raça e deficiência deste hóspede serão apagadas.</p>
      <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" className="min-h-11" onClick={onDone}>
          Voltar
        </Button>
        <SubmitButton pending={pending} pendingLabel="Removendo..." variant="destructive">
          Remover dados opcionais
        </SubmitButton>
      </div>
    </form>
  );
}

type Mode = 'view' | 'edit' | 'delete';

/**
 * "Dados opcionais (raça e deficiência)" de um hóspede, recolhido. Só para quem tem
 * `guests.view_documents` (quem renderiza decide). Diz se há algo informado; os valores só vêm
 * ao tocar em "Mostrar", que fica no registro de acessos.
 */
export function SensitiveSection({
  context,
  guest,
}: {
  context: FichaContext;
  guest: GuestFichaView;
}) {
  const [revealed, reveal, revealing] = useActionState(
    revealSensitiveAction.bind(null, context.tenantSlug),
    null,
  );
  const [hidden, setHidden] = useState(true);
  const [mode, setMode] = useState<Mode>('view');
  const values = !hidden && revealed?.ok ? revealed.value : null;
  const { domains } = context;

  function show() {
    const form = new FormData();
    form.set('reservationId', context.reservationId);
    form.set('guestId', guest.guestId);
    setHidden(false);
    startTransition(() => reveal(form));
  }

  function done() {
    setMode('view');
    setHidden(true);
  }

  return (
    <details data-field="guest-sensitive" className="group rounded-lg border border-border">
      <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 px-3.5 py-2 text-sm font-medium">
        <span>Dados opcionais (raça e deficiência)</span>
        <span className="flex items-center gap-1.5 font-normal text-muted-foreground">
          {guest.hasSensitive ? (
            <CircleCheck aria-hidden="true" className="size-4 text-primary" />
          ) : (
            <CircleDashed aria-hidden="true" className="size-4" />
          )}
          {guest.hasSensitive ? 'Informado' : 'Não informado'}
        </span>
      </summary>
      <div className="flex flex-col gap-3 border-t border-border px-3.5 py-3">
        {mode === 'edit' ? (
          <SensitiveForm context={context} guest={guest} initial={values} onDone={done} />
        ) : mode === 'delete' ? (
          <DeleteSensitiveForm context={context} guest={guest} onDone={done} />
        ) : (
          <>
            {revealed && !revealed.ok && !hidden ? <FormAlert>{revealed.error}</FormAlert> : null}
            {values ? (
              <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
                <dt className="text-muted-foreground">Raça ou cor</dt>
                <dd>{labelOf(domains['pessoas/racas'], values.race) ?? 'Não informado'}</dd>
                <dt className="text-muted-foreground">Deficiência</dt>
                <dd>
                  {labelOf(domains['pessoas/opcao_deficiencia'], values.disability) ??
                    'Não informado'}
                  {values.disabilityType
                    ? ` (${labelOf(domains['pessoas/tipos_deficiencia'], values.disabilityType) ?? values.disabilityType})`
                    : ''}
                </dd>
                <dt className="text-muted-foreground">Autorização</dt>
                <dd>
                  {new Date(values.consentAt).toLocaleDateString('pt-BR')},{' '}
                  {CONSENTED_BY[values.consentedBy]}
                </dd>
              </dl>
            ) : null}
            <p className="text-sm text-muted-foreground">
              Só a recepção vê. Cada vez que alguém mostra esses dados fica registrado.
            </p>
            <div className="flex flex-wrap gap-2">
              {guest.hasSensitive ? (
                values ? (
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11"
                    onClick={() => setHidden(true)}
                  >
                    <EyeOff aria-hidden="true" />
                    Ocultar
                  </Button>
                ) : (
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11"
                    disabled={revealing}
                    onClick={show}
                  >
                    <Eye aria-hidden="true" />
                    {revealing ? 'Abrindo...' : 'Mostrar'}
                    <span className="sr-only"> dados opcionais de {guest.values.name}</span>
                  </Button>
                )
              ) : null}
              {/* Editar o que já existe só depois de "Mostrar": o formulário parte dos valores. */}
              {guest.anonymized || (guest.hasSensitive && !values) ? null : (
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  onClick={() => setMode('edit')}
                >
                  <Pencil aria-hidden="true" />
                  {guest.hasSensitive ? 'Editar' : 'Informar'}
                </Button>
              )}
              {guest.hasSensitive ? (
                <Button
                  type="button"
                  variant="ghost"
                  className="min-h-11"
                  onClick={() => setMode('delete')}
                >
                  <Trash2 aria-hidden="true" />
                  Remover
                </Button>
              ) : null}
            </div>
          </>
        )}
      </div>
    </details>
  );
}
