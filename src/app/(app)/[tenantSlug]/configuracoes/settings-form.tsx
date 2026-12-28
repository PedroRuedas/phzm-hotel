'use client';

import { Check, Copy } from 'lucide-react';
import { useState } from 'react';

import { CheckboxField } from '@/components/form/checkbox-field';
import { FormAlert } from '@/components/form/form-alert';
import { SelectField } from '@/components/form/select-field';
import { SubmitButton } from '@/components/form/submit-button';
import { TextField } from '@/components/form/text-field';
import { TextareaField } from '@/components/form/textarea-field';
import { useActionForm } from '@/components/form/use-action-form';
import { Button } from '@/components/ui/button';
import { centsToInput } from '@/lib/money';
import type { PrivacySettingsView, SettingsView } from '@/modules/settings/settings';

import { updatePrivacySettingsAction, updateSettingsAction } from './actions';

const FIELD_NAMES = [
  'depositType',
  'depositValue',
  'siteHoldMinutes',
  'deskHoldHours',
  'noShowCutoffTime',
  'pixKey',
  'pixKeyType',
  'pixHolderName',
  'whatsappContact',
  'addressLine',
  'publicDescription',
] as const;

const DEPOSIT_OPTIONS = [
  { value: 'PCT', label: 'Percentual do total' },
  { value: 'FIXED', label: 'Valor fixo' },
  { value: 'FULL', label: 'Pagamento total' },
];

const PIX_TYPE_OPTIONS = [
  { value: '', label: 'Não informado' },
  { value: 'CPF', label: 'CPF' },
  { value: 'CNPJ', label: 'CNPJ' },
  { value: 'EMAIL', label: 'E-mail' },
  { value: 'PHONE', label: 'Celular' },
  { value: 'RANDOM', label: 'Chave aleatória' },
];

function depositInitial(settings: SettingsView): string {
  if (settings.depositType === 'FIXED') return centsToInput(settings.depositValue);
  if (settings.depositType === 'PCT') return String(settings.depositValue);
  return '';
}

function Section({
  title,
  hint,
  children,
}: {
  title: string;
  hint: string;
  children: React.ReactNode;
}) {
  const id = `secao-${title.toLowerCase().replace(/[^a-z]+/g, '-')}`;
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

export function SettingsForm({
  tenantSlug,
  settings,
  publicUrl,
}: {
  tenantSlug: string;
  settings: SettingsView;
  publicUrl: string;
}) {
  const { formProps, pending, fieldErrors, formAlert } = useActionForm(
    updateSettingsAction.bind(null, tenantSlug),
    { fields: FIELD_NAMES },
  );
  const snippet = buttonSnippet(publicUrl);

  return (
    <form {...formProps} aria-label="Configurações do hotel" className="flex flex-col gap-8">
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}

      <Section
        title="Sinal e prazos"
        hint="Quanto o hóspede paga para garantir o quarto e por quanto tempo a reserva espera."
      >
        <div className="grid gap-5 sm:grid-cols-2">
          <SelectField
            label="Como calcular o sinal"
            name="depositType"
            options={DEPOSIT_OPTIONS}
            defaultValue={settings.depositType}
            error={fieldErrors.depositType}
          />
          <TextField
            label="Valor do sinal"
            name="depositValue"
            inputMode="decimal"
            autoComplete="off"
            defaultValue={depositInitial(settings)}
            error={fieldErrors.depositValue}
            description="Percentual (0 a 100) ou reais, conforme o tipo. Ignorado no pagamento total."
          />
          <TextField
            label="Espera no site (minutos)"
            name="siteHoldMinutes"
            type="number"
            inputMode="numeric"
            min={10}
            max={120}
            defaultValue={settings.siteHoldMinutes}
            error={fieldErrors.siteHoldMinutes}
            description="Tempo para o hóspede pagar o sinal depois de reservar pelo site (10 a 120)."
          />
          <TextField
            label="Espera na recepção (horas)"
            name="deskHoldHours"
            type="number"
            inputMode="numeric"
            min={1}
            max={168}
            defaultValue={settings.deskHoldHours}
            error={fieldErrors.deskHoldHours}
            description="Tempo para pagar o sinal de uma reserva feita no balcão (1 a 168)."
          />
          <TextField
            label="Horário limite do no-show"
            name="noShowCutoffTime"
            inputMode="numeric"
            autoComplete="off"
            placeholder="18:00"
            defaultValue={settings.noShowCutoffTime}
            error={fieldErrors.noShowCutoffTime}
            description="Depois deste horário, no dia da chegada, a reserva pode ser marcada como não compareceu."
          />
        </div>
      </Section>

      <Section
        title="Pix"
        hint="A chave que o hóspede vê para pagar o sinal. A confirmação do pagamento é manual."
      >
        <div className="grid gap-5 sm:grid-cols-2">
          <TextField
            label="Chave Pix"
            name="pixKey"
            autoComplete="off"
            defaultValue={settings.pixKey ?? ''}
            error={fieldErrors.pixKey}
          />
          <SelectField
            label="Tipo da chave"
            name="pixKeyType"
            options={PIX_TYPE_OPTIONS}
            defaultValue={settings.pixKeyType ?? ''}
            error={fieldErrors.pixKeyType}
          />
          <TextField
            label="Nome do titular"
            name="pixHolderName"
            autoComplete="off"
            defaultValue={settings.pixHolderName ?? ''}
            error={fieldErrors.pixHolderName}
            description="Aparece para o hóspede conferir antes de pagar."
          />
        </div>
      </Section>

      <Section
        title="Página de reservas"
        hint="A página pública onde o hóspede reserva sozinho. Só funciona com a chave Pix preenchida."
      >
        <CheckboxField
          name="publicBookingEnabled"
          label="Aceitar reservas pelo site"
          description="Desligado, a página pública avisa que as reservas estão fechadas."
          defaultChecked={settings.publicBookingEnabled}
        />
        <div className="grid gap-5 sm:grid-cols-2">
          <TextField
            label="WhatsApp do hotel"
            name="whatsappContact"
            inputMode="tel"
            autoComplete="off"
            placeholder="+5511999990000"
            defaultValue={settings.whatsappContact ?? ''}
            error={fieldErrors.whatsappContact}
            description="Formato internacional, com + e DDI."
          />
          <TextField
            label="Endereço"
            name="addressLine"
            autoComplete="off"
            defaultValue={settings.addressLine ?? ''}
            error={fieldErrors.addressLine}
          />
        </div>
        <TextareaField
          label="Descrição"
          name="publicDescription"
          defaultValue={settings.publicDescription ?? ''}
          error={fieldErrors.publicDescription}
          description="Um parágrafo sobre o hotel, mostrado no topo da página pública."
        />
        <div className="flex flex-col gap-4 border-t border-border pt-5">
          <CopyBox label="Link público" value={publicUrl} />
          <CopyBox label="Botão “Reservar” para o seu site (HTML)" value={snippet} multiline />
        </div>
      </Section>

      <div>
        <SubmitButton pending={pending} pendingLabel="Salvando…" className="min-h-11">
          Salvar configurações
        </SubmitButton>
      </div>
    </form>
  );
}

const PRIVACY_FIELD_NAMES = ['documentRetentionDays', 'precheckinDocuments'] as const;

const PRECHECKIN_DOCUMENTS_OPTIONS = [
  { value: 'OFF', label: 'Não pedir a foto' },
  { value: 'OPTIONAL', label: 'Pedir a foto, sem obrigar' },
  { value: 'REQUIRED', label: 'Exigir a foto de quem tem 18 anos ou mais' },
];

/** O texto da tela (§5.1.6), com o prazo gravado. */
export function retentionCopy(days: number): string {
  return `As fotos de documento são apagadas ${days} dias depois da saída. As cópias de segurança são apagadas em até 14 dias depois disso.`;
}

/**
 * "Privacidade" (Fase 5B §5.1.6, §5.6): prazo das fotos de documento e se o pré-check-in pede a
 * foto. Formulário separado do principal (não dá para aninhar `<form>`). Sem storage no
 * servidor, a escolha do pré-check-in some e a tela avisa.
 */
export function PrivacySettingsForm({
  tenantSlug,
  privacy,
  documentsAvailable,
}: {
  tenantSlug: string;
  privacy: PrivacySettingsView;
  documentsAvailable: boolean;
}) {
  const { formProps, pending, fieldErrors, formAlert } = useActionForm(
    updatePrivacySettingsAction.bind(null, tenantSlug),
    { fields: PRIVACY_FIELD_NAMES },
  );
  return (
    <form {...formProps} aria-label="Privacidade" className="flex flex-col gap-5">
      <Section
        title="Privacidade"
        hint="Por quanto tempo o hotel guarda as fotos de documento e se o pré-check-in pede a foto."
      >
        {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
        <div className="grid gap-5 sm:grid-cols-2">
          <TextField
            label="Apagar as fotos de documento depois de (dias)"
            name="documentRetentionDays"
            type="number"
            inputMode="numeric"
            min={0}
            max={1825}
            defaultValue={privacy.documentRetentionDays}
            error={fieldErrors.documentRetentionDays}
            description={retentionCopy(privacy.documentRetentionDays)}
          />
          {documentsAvailable ? (
            <SelectField
              label="Foto do documento no pré-check-in"
              name="precheckinDocuments"
              options={PRECHECKIN_DOCUMENTS_OPTIONS}
              defaultValue={privacy.precheckinDocuments}
              error={fieldErrors.precheckinDocuments}
            />
          ) : (
            <p className="text-sm text-muted-foreground">
              Documentos não disponíveis neste servidor
            </p>
          )}
        </div>
        <div>
          <SubmitButton pending={pending} pendingLabel="Salvando…" className="min-h-11">
            Salvar privacidade
          </SubmitButton>
        </div>
      </Section>
    </form>
  );
}

function buttonSnippet(url: string): string {
  return `<a href="${url}" target="_blank" rel="noopener" style="display:inline-block;padding:12px 24px;border-radius:8px;background:#0f4c5c;color:#fff;font:600 16px sans-serif;text-decoration:none">Reservar</a>`;
}

function CopyBox({
  label,
  value,
  multiline = false,
}: {
  label: string;
  value: string;
  multiline?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      // Sem permissão da área de transferência: o texto continua selecionável acima.
    }
  }
  return (
    <div className="flex flex-col gap-2">
      <p className="text-[0.9375rem] font-medium">{label}</p>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start">
        <code
          className={`min-w-0 flex-1 rounded-lg border border-input bg-muted/40 px-3 py-2.5 text-sm break-all select-all ${multiline ? 'whitespace-pre-wrap' : ''}`}
        >
          {value}
        </code>
        <Button type="button" variant="outline" className="min-h-11" onClick={copy}>
          {copied ? (
            <>
              <Check aria-hidden="true" /> Copiado
            </>
          ) : (
            <>
              <Copy aria-hidden="true" /> Copiar
            </>
          )}
        </Button>
      </div>
      <span role="status" className="sr-only">
        {copied ? `${label} copiado.` : ''}
      </span>
    </div>
  );
}
