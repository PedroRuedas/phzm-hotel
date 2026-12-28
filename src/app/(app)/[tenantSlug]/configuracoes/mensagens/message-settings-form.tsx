'use client';

import { CheckboxField } from '@/components/form/checkbox-field';
import { FormAlert } from '@/components/form/form-alert';
import { SubmitButton } from '@/components/form/submit-button';
import { TextField } from '@/components/form/text-field';
import { useActionForm } from '@/components/form/use-action-form';
import type { MessageSettingsView } from '@/modules/settings/settings';

import { updateMessageSettingsAction } from './actions';

const FIELD_NAMES = ['reminderDaysBefore', 'arrivalInstructions', 'reviewUrl'] as const;

function Section({
  id,
  title,
  hint,
  children,
}: {
  id: string;
  title: string;
  hint: string;
  children: React.ReactNode;
}) {
  return (
    <section
      aria-labelledby={id}
      className="flex flex-col gap-5 rounded-2xl border border-border bg-card p-5 sm:p-7"
    >
      <div className="flex flex-col gap-1">
        <h2 id={id} className="text-xl font-semibold tracking-tight">
          {title}
        </h2>
        <p className="text-sm text-muted-foreground">{hint}</p>
      </div>
      {children}
    </section>
  );
}

/** Lembrete antes da chegada, instruções de chegada e avaliação pós-estadia (§5.5.8). */
export function MessageSettingsForm({
  tenantSlug,
  settings,
}: {
  tenantSlug: string;
  settings: MessageSettingsView;
}) {
  const { formProps, pending, fieldErrors, formAlert } = useActionForm(
    updateMessageSettingsAction.bind(null, tenantSlug),
    { fields: FIELD_NAMES },
  );

  return (
    <form {...formProps} aria-label="Configurações das mensagens" className="flex flex-col gap-8">
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}

      <Section
        id="secao-lembrete"
        title="Lembrete de chegada"
        hint="Alguns dias antes da entrada, o hóspede recebe um lembrete. Se a ficha estiver incompleta, recebe o link para preencher."
      >
        <CheckboxField
          name="reminderEnabled"
          label="Mandar o lembrete de chegada"
          description="Sai a partir das 10h, no horário do hotel."
          defaultChecked={settings.reminderEnabled}
        />
        <div className="grid gap-5 sm:grid-cols-2">
          <TextField
            label="Quantos dias antes"
            name="reminderDaysBefore"
            type="number"
            inputMode="numeric"
            min={1}
            max={7}
            defaultValue={settings.reminderDaysBefore}
            error={fieldErrors.reminderDaysBefore}
            description="De 1 a 7 dias antes da entrada."
          />
          <TextField
            label="Instruções de chegada"
            name="arrivalInstructions"
            autoComplete="off"
            maxLength={300}
            defaultValue={settings.arrivalInstructions ?? ''}
            error={fieldErrors.arrivalInstructions}
            description="Uma linha, até 300 caracteres. Em branco, o lembrete termina com “Até breve!”."
          />
        </div>
      </Section>

      <Section
        id="secao-avaliacao"
        title="Avaliação da estadia"
        hint="No dia seguinte à saída, o hóspede que autorizou o WhatsApp recebe um convite para avaliar."
      >
        <CheckboxField
          name="reviewEnabled"
          label="Pedir a avaliação depois da saída"
          description="Só pelo WhatsApp. Precisa do link de avaliação."
          defaultChecked={settings.reviewEnabled}
        />
        <TextField
          label="Link de avaliação"
          name="reviewUrl"
          type="url"
          inputMode="url"
          autoComplete="off"
          placeholder="https://"
          defaultValue={settings.reviewUrl ?? ''}
          error={fieldErrors.reviewUrl}
          description="A página onde o hóspede avalia o hotel, como Google ou TripAdvisor."
        />
      </Section>

      <div>
        <SubmitButton pending={pending} pendingLabel="Salvando…" className="min-h-11">
          Salvar mensagens
        </SubmitButton>
      </div>
    </form>
  );
}
