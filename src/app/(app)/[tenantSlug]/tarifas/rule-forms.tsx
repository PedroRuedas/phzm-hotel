'use client';

import { Trash2 } from 'lucide-react';
import { useId, useRef, useState } from 'react';

import { CheckboxField } from '@/components/form/checkbox-field';
import { FieldErrorText } from '@/components/form/field-error-text';
import { FormAlert } from '@/components/form/form-alert';
import { SelectField } from '@/components/form/select-field';
import { SubmitButton } from '@/components/form/submit-button';
import { TextField } from '@/components/form/text-field';
import { useActionForm } from '@/components/form/use-action-form';
import { Button } from '@/components/ui/button';
import { FieldLegend, FieldSet } from '@/components/ui/field';

import { createPriceRuleAction, deletePriceRuleAction } from './actions';
import { RULE_KIND_LABELS, WEEKDAY_LABELS } from './labels';

const KIND_HELP: Record<keyof typeof RULE_KIND_LABELS, string> = {
  WEEKEND: 'Vale nas noites dos dias marcados. Datas opcionais limitam a época.',
  HOLIDAY: 'Vale na noite do feriado e na véspera (nacionais e os locais abaixo).',
  SEASON: 'Vale em todas as noites entre as datas.',
  DATE_OVERRIDE: 'Vence todas as outras regras nas datas escolhidas.',
};

const RULE_FIELDS = ['kind', 'name', 'amount', 'pctAdjust', 'startDate', 'endDate', 'minStay'];

export function NewPriceRuleForm({
  tenantSlug,
  roomTypeId,
}: {
  tenantSlug: string;
  roomTypeId: string;
}) {
  const [kind, setKind] = useState<keyof typeof RULE_KIND_LABELS>('WEEKEND');
  const { pending, fieldErrors, formAlert, formProps } = useActionForm(
    createPriceRuleAction.bind(null, tenantSlug),
    { resetOnSuccess: true, fields: [...RULE_FIELDS, ...(kind === 'WEEKEND' ? ['weekdays'] : [])] },
  );
  const weekdaysErrorId = `${useId()}-weekdays-error`;
  const datesRequired = kind === 'SEASON' || kind === 'DATE_OVERRIDE';

  return (
    <form
      {...formProps}
      onReset={() => setKind('WEEKEND')}
      aria-label="Nova regra de preço"
      className="flex flex-col gap-5"
    >
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
      <input type="hidden" name="roomTypeId" value={roomTypeId} />
      <div className="grid gap-5 sm:grid-cols-2">
        <SelectField
          label="Tipo de regra"
          name="kind"
          value={kind}
          onChange={(e) => setKind(e.target.value as keyof typeof RULE_KIND_LABELS)}
          options={Object.entries(RULE_KIND_LABELS).map(([value, label]) => ({ value, label }))}
          description={KIND_HELP[kind]}
          error={fieldErrors.kind}
        />
        <TextField
          label="Nome da regra"
          name="name"
          autoComplete="off"
          error={fieldErrors.name}
          description="Ex.: Alta temporada, Réveillon."
        />
        <TextField
          label="Preço da noite"
          name="amount"
          prefix="R$"
          inputMode="decimal"
          autoComplete="off"
          error={fieldErrors.amount}
          description="Substitui a diária base. Ou use o ajuste ao lado."
        />
        <TextField
          label="Ou ajuste sobre a base (%)"
          name="pctAdjust"
          type="number"
          inputMode="numeric"
          error={fieldErrors.pctAdjust}
          description="Ex.: 20 para +20%, -10 para 10% a menos."
        />
        <TextField
          label={datesRequired ? 'Início' : 'Início (opcional)'}
          name="startDate"
          type="date"
          error={fieldErrors.startDate}
        />
        <TextField
          label={datesRequired ? 'Fim' : 'Fim (opcional)'}
          name="endDate"
          type="date"
          error={fieldErrors.endDate}
          description="Última noite incluída."
        />
        <TextField
          label="Estadia mínima (noites)"
          name="minStay"
          type="number"
          inputMode="numeric"
          min={1}
          error={fieldErrors.minStay}
          description="Opcional."
        />
      </div>
      {kind === 'WEEKEND' ? (
        <FieldSet aria-describedby={fieldErrors.weekdays ? weekdaysErrorId : undefined}>
          <FieldLegend className="text-[0.9375rem]">Noites da regra</FieldLegend>
          <div className="grid grid-cols-2 gap-x-4 sm:grid-cols-4">
            {WEEKDAY_LABELS.map((label, day) => (
              <CheckboxField
                key={label}
                name="weekdays"
                value={String(day)}
                label={label}
                defaultChecked={day === 5 || day === 6}
              />
            ))}
          </div>
          {fieldErrors.weekdays ? (
            <FieldErrorText id={weekdaysErrorId}>{fieldErrors.weekdays}</FieldErrorText>
          ) : null}
        </FieldSet>
      ) : null}
      <SubmitButton pending={pending} pendingLabel="Criando…" className="w-full sm:w-fit">
        Criar regra
      </SubmitButton>
    </form>
  );
}

export function DeletePriceRuleForm({
  tenantSlug,
  ruleId,
  name,
}: {
  tenantSlug: string;
  ruleId: string;
  name: string;
}) {
  const [confirming, setConfirming] = useState(false);
  const confirmationId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const { pending, formAlert, formProps } = useActionForm(
    deletePriceRuleAction.bind(null, tenantSlug),
    { onSuccess: () => setConfirming(false) },
  );
  return (
    <form {...formProps} aria-label={`Remover regra ${name}`} className="flex flex-col gap-2">
      <input type="hidden" name="id" value={ruleId} />
      <Button
        ref={trigger}
        type="button"
        variant="ghost"
        aria-expanded={confirming}
        aria-controls={confirmationId}
        aria-label={`Remover regra ${name}`}
        disabled={pending}
        className="w-full text-destructive hover:text-destructive sm:w-fit"
        onClick={() => setConfirming(!confirming)}
      >
        <Trash2 aria-hidden="true" data-icon="inline-start" />
        Remover
      </Button>
      <div id={confirmationId} hidden={!confirming}>
        {confirming ? (
          <div className="flex flex-col gap-3">
            <p id={`${confirmationId}-impact`} className="text-sm">
              A regra {name} deixará de ser aplicada aos preços das próximas reservas.
            </p>
            <div className="flex flex-wrap gap-2">
              <SubmitButton
                pending={pending}
                pendingLabel="Removendo…"
                variant="destructive"
                aria-describedby={`${confirmationId}-impact`}
              >
                Confirmar remoção
              </SubmitButton>
              <Button
                type="button"
                variant="ghost"
                disabled={pending}
                onClick={() => {
                  setConfirming(false);
                  trigger.current?.focus();
                }}
              >
                Cancelar
              </Button>
            </div>
          </div>
        ) : null}
      </div>
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
    </form>
  );
}
