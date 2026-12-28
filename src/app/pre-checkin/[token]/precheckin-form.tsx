'use client';

import { CircleAlert, CircleCheck, LoaderCircle, UserMinus, UserPlus } from 'lucide-react';
import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react';

import { prepareUpload } from '@/components/documents/prepare-upload';
import {
  EMPTY_FICHA_DOCUMENTS,
  FICHA_FORM_FIELDS,
  FichaFields,
  type FichaValues,
} from '@/components/ficha/ficha-fields';
import { CheckboxField } from '@/components/form/checkbox-field';
import { FieldErrorText } from '@/components/form/field-error-text';
import { FormAlert } from '@/components/form/form-alert';
import { SelectField } from '@/components/form/select-field';
import { SubmitButton } from '@/components/form/submit-button';
import { useActionForm } from '@/components/form/use-action-form';
import { Button } from '@/components/ui/button';
import { activeOptions, type DomainOption, type FnrhDomains } from '@/modules/guests/fnrh-domains';

import { submitPrecheckinAction } from './actions';

/** Aviso de recebido: o mesmo da página quando o link já foi usado. */
export function PrecheckinReceived({ hotelName }: { hotelName: string }) {
  return (
    <div
      role="status"
      className="flex flex-col gap-3 rounded-2xl border border-border bg-card p-5 sm:p-6"
    >
      <p className="flex items-center gap-2 font-heading text-2xl font-semibold tracking-tight">
        <CircleCheck aria-hidden="true" className="size-6 shrink-0 text-primary" />
        Recebido, obrigado!
      </p>
      <p className="text-base leading-relaxed text-pretty text-muted-foreground">
        Sua ficha chegou para a equipe de {hotelName}. Na chegada é só apresentar um documento com
        foto. Se precisar corrigir algum dado, fale com a recepção.
      </p>
    </div>
  );
}

export type PrecheckinDocumentsMode = 'OFF' | 'OPTIONAL' | 'REQUIRED';

type UploadKind = 'FRONT' | 'BACK' | 'PASSPORT';

/** As fotos que o hóspede pode mandar por pessoa (o mesmo tipo de novo substitui o anterior). */
const UPLOAD_KINDS: ReadonlyArray<{ kind: UploadKind; label: string }> = [
  { kind: 'FRONT', label: 'Frente do documento' },
  { kind: 'BACK', label: 'Verso do documento' },
  { kind: 'PASSPORT', label: 'Passaporte' },
];

const ACCEPT = 'image/jpeg,image/png,image/webp,application/pdf';
const UPLOAD_FAILED = 'Não deu para enviar a foto. Confira a conexão e tente de novo.';
const WAIT_UPLOAD = 'Aguarde a foto terminar de enviar';

type Upload = { status: 'pending' } | { status: 'done' } | { status: 'error'; error: string };
type Uploads = Readonly<Record<string, Upload>>;

const uploadKey = (slot: number, kind: UploadKind) => `${slot}:${kind}`;

/** Campos de cada hóspede que mostram o próprio erro, com o prefixo do slot. */
const GUEST_FIELDS = [
  ...FICHA_FORM_FIELDS,
  'guardianSlot',
  'race',
  'disability',
  'disabilityType',
] as const;

/** Opções de um domínio com a primeira linha vazia. */
function options(list: readonly DomainOption[], empty: string) {
  return [
    { value: '', label: empty },
    ...activeOptions(list).map((o) => ({ value: o.code, label: o.label })),
  ];
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * Fotos do documento de um hóspede do formulário. Cada arquivo sobe assim que é escolhido
 * (`POST /pre-checkin/<token>/documentos`), depois da caixa de autorização: a do próprio
 * hóspede no slot 0 e "Este acompanhante autorizou o envio" nos demais.
 */
function DocumentUploads({
  token,
  slot,
  mode,
  consentVersion,
  uploads,
  disabled,
  onUpload,
}: {
  token: string;
  slot: number;
  mode: Exclude<PrecheckinDocumentsMode, 'OFF'>;
  consentVersion: string;
  uploads: Uploads;
  disabled: boolean;
  onUpload: (slot: number, kind: UploadKind, upload: Upload) => void;
}) {
  const [authorized, setAuthorized] = useState(false);
  const companion = slot > 0;

  async function send(kind: UploadKind, file: File) {
    onUpload(slot, kind, { status: 'pending' });
    try {
      const body = await prepareUpload(file);
      const params = new URLSearchParams({ slot: String(slot), kind, consent: '1' });
      if (companion) params.set('companionAuthorized', '1');
      const response = await fetch(
        `/pre-checkin/${encodeURIComponent(token)}/documentos?${params}`,
        {
          method: 'POST',
          headers: { 'Content-Type': body.type || file.type },
          body,
        },
      );
      const result = (await response.json().catch(() => null)) as {
        ok?: boolean;
        error?: string;
      } | null;
      if (!response.ok || !result?.ok) {
        onUpload(slot, kind, { status: 'error', error: result?.error ?? UPLOAD_FAILED });
        return;
      }
      onUpload(slot, kind, { status: 'done' });
    } catch {
      onUpload(slot, kind, { status: 'error', error: UPLOAD_FAILED });
    }
  }

  return (
    <fieldset className="flex min-w-0 flex-col gap-4">
      <legend className="mb-1 text-base font-semibold">Foto do documento</legend>
      <p className="text-sm text-muted-foreground">
        {mode === 'REQUIRED'
          ? 'Obrigatória para quem tem 18 anos ou mais: passaporte, ou frente e verso.'
          : 'Opcional. Agiliza a chegada: passaporte, ou frente e verso.'}
      </p>
      <CheckboxField
        name={`g${slot}.documentsConsent`}
        checked={authorized}
        onChange={(event) => setAuthorized(event.currentTarget.checked)}
        label={
          companion
            ? 'Este acompanhante autorizou o envio'
            : 'Concordo em guardar a foto do meu documento'
        }
        description={`A foto fica cifrada e só a recepção vê. Termo versão ${consentVersion}.`}
      />
      {UPLOAD_KINDS.map(({ kind, label }) => {
        const upload = uploads[uploadKey(slot, kind)];
        return (
          <div key={kind} className="flex flex-col gap-1.5">
            <label className="flex flex-col gap-1.5 text-[0.9375rem] font-medium">
              {label}
              <input
                type="file"
                accept={ACCEPT}
                capture="environment"
                disabled={!authorized || disabled}
                onChange={(event) => {
                  const file = event.currentTarget.files?.[0];
                  if (file) void send(kind, file);
                }}
                className="min-h-11 text-sm font-normal file:mr-3 file:min-h-11 file:rounded-md file:border file:border-border file:bg-background file:px-3 disabled:opacity-60"
              />
            </label>
            <p aria-live="polite" className="text-sm" data-upload-status={kind}>
              {upload?.status === 'pending' ? (
                <span className="flex items-center gap-1.5 text-muted-foreground">
                  <LoaderCircle
                    aria-hidden="true"
                    className="size-4 animate-spin motion-reduce:animate-none"
                  />
                  Enviando...
                </span>
              ) : upload?.status === 'done' ? (
                <span className="flex items-center gap-1.5">
                  <CircleCheck aria-hidden="true" className="size-4 text-primary" />
                  {label}: enviada
                </span>
              ) : upload?.status === 'error' ? (
                <span className="flex items-center gap-1.5 text-destructive">
                  <CircleAlert aria-hidden="true" className="size-4" />
                  {upload.error}
                </span>
              ) : null}
            </p>
          </div>
        );
      })}
      <p className="text-sm text-muted-foreground">
        {authorized
          ? 'JPG, PNG, WebP ou PDF, até 10 MB. Fotos grandes são reduzidas antes do envio.'
          : 'Marque a autorização para escolher as fotos.'}
      </p>
    </fieldset>
  );
}

/**
 * "Dados opcionais (raça e deficiência)", recolhido: só para o principal e para o menor sob a
 * responsabilidade dele (com "Sou o responsável legal por este menor"). Sem a caixa do
 * consentimento específico o servidor ignora os campos.
 */
function SensitiveFields({
  slot,
  domains,
  guardian,
  consentText,
  fieldErrors,
}: {
  slot: number;
  domains: FnrhDomains;
  guardian: boolean;
  consentText: string;
  fieldErrors: Record<string, string>;
}) {
  const [disability, setDisability] = useState('');
  const n = (field: string) => `g${slot}.${field}`;
  const hasError = ['race', 'disability', 'disabilityType'].some((f) => fieldErrors[n(f)]);
  return (
    <details
      data-field="precheckin-sensitive"
      open={hasError || undefined}
      className="group rounded-lg border border-border"
    >
      <summary className="flex min-h-11 cursor-pointer list-none items-center px-3.5 py-2 text-[0.9375rem] font-medium">
        Dados opcionais (raça e deficiência)
      </summary>
      <div className="flex flex-col gap-4 border-t border-border px-3.5 py-3">
        <CheckboxField name={n('sensitiveConsent')} label={consentText} />
        {guardian ? (
          <CheckboxField
            name={n('guardianConfirmed')}
            label="Sou o responsável legal por este menor"
          />
        ) : null}
        <SelectField
          label="Raça ou cor"
          name={n('race')}
          defaultValue=""
          options={options(domains['pessoas/racas'], 'Não informar')}
          error={fieldErrors[n('race')]}
        />
        <SelectField
          label="Tem alguma deficiência?"
          name={n('disability')}
          value={disability}
          onChange={(event) => setDisability(event.currentTarget.value)}
          options={options(domains['pessoas/opcao_deficiencia'], 'Não informar')}
          error={fieldErrors[n('disability')]}
        />
        {disability === 'SIM' ? (
          <SelectField
            label="Tipo de deficiência"
            name={n('disabilityType')}
            defaultValue=""
            options={options(domains['pessoas/tipos_deficiencia'], 'Escolha o tipo')}
            error={fieldErrors[n('disabilityType')]}
          />
        ) : null}
      </div>
    </details>
  );
}

interface FormGuest {
  slot: number;
  /** Chave estável do bloco na tela (o slot pode voltar a ser usado depois de remover). */
  key: number;
}

/** Um acompanhante: a mesma ficha, o responsável quando é menor, foto e dados opcionais. */
function CompanionBlock({
  guest,
  index,
  others,
  values,
  checkIn,
  countries,
  domains,
  fieldErrors,
  children,
  sensitive,
  onRemove,
}: {
  guest: FormGuest;
  index: number;
  /** Os outros hóspedes do formulário, para escolher o responsável. */
  others: ReadonlyArray<{ slot: number; label: string }>;
  values: FichaValues;
  checkIn: string;
  countries: readonly DomainOption[];
  domains: FnrhDomains;
  fieldErrors: Record<string, string>;
  children: React.ReactNode;
  /** Raça e deficiência do menor, quando o responsável é quem preenche. */
  sensitive: React.ReactNode;
  onRemove: () => void;
}) {
  const [minor, setMinor] = useState(false);
  const [guardianSlot, setGuardianSlot] = useState('0');
  const prefix = `g${guest.slot}.`;
  const title = `Acompanhante ${index}`;
  const onMinorChange = useCallback((value: boolean) => setMinor(value), []);
  return (
    <section
      aria-label={title}
      data-slot={guest.slot}
      className="flex flex-col gap-8 rounded-2xl border border-border p-4 sm:p-6"
    >
      <input type="hidden" name="slots" value={guest.slot} />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-heading text-xl font-semibold tracking-tight">{title}</h2>
        <Button type="button" variant="ghost" className="min-h-11" onClick={onRemove}>
          <UserMinus aria-hidden="true" />
          Remover<span className="sr-only"> {title.toLowerCase()}</span>
        </Button>
      </div>
      <FichaFields
        values={values}
        documents={EMPTY_FICHA_DOCUMENTS}
        checkIn={checkIn}
        countries={countries}
        domains={domains}
        fieldErrors={fieldErrors}
        prefix={prefix}
        trip={false}
        guardianDescription={
          guardianSlot === ''
            ? 'O responsável não está nesta ficha: informe o documento dele.'
            : 'Opcional: o responsável escolhido abaixo já vale para o governo.'
        }
        onMinorChange={onMinorChange}
      />
      {minor ? (
        <SelectField
          label="Responsável pelo menor"
          name={`${prefix}guardianSlot`}
          value={guardianSlot}
          onChange={(event) => setGuardianSlot(event.currentTarget.value)}
          options={[
            ...others.map((o) => ({ value: String(o.slot), label: o.label })),
            { value: '', label: 'Alguém que não está nesta ficha' },
          ]}
          error={fieldErrors[`${prefix}guardianSlot`]}
        />
      ) : null}
      {children}
      {minor && guardianSlot === '0' ? sensitive : null}
    </section>
  );
}

export function PrecheckinForm({
  token,
  hotelName,
  checkIn,
  values,
  countries,
  domains,
  consentVersion,
  capacity,
  registeredCount,
  documentsMode,
  documentsConsentVersion,
  sensitiveConsentText,
}: {
  token: string;
  hotelName: string;
  checkIn: string;
  values: FichaValues;
  countries: readonly DomainOption[];
  domains: FnrhDomains;
  consentVersion: string;
  /** Quantas pessoas a reserva comporta, contando o principal. */
  capacity: number;
  /** Quantos hóspedes a recepção já cadastrou (só a contagem). */
  registeredCount: number;
  documentsMode: PrecheckinDocumentsMode;
  documentsConsentVersion: string;
  sensitiveConsentText: string;
}) {
  const [done, setDone] = useState(false);
  const [guests, setGuests] = useState<FormGuest[]>([{ slot: 0, key: 0 }]);
  const [uploads, setUploads] = useState<Uploads>({});
  const nextKey = useRef(1);
  /** Slots que já subiram foto: só voltam a ser usados se não houver outro livre. */
  const slotsWithUploads = useRef(new Set<number>());
  const fields = [...guests.flatMap((g) => GUEST_FIELDS.map((f) => `g${g.slot}.${f}`)), 'consent'];
  const { pending, fieldErrors, formAlert, formProps } = useActionForm(
    submitPrecheckinAction.bind(null, token),
    { fields, onSuccess: () => setDone(true) },
  );
  const top = useRef<HTMLDivElement>(null);
  const uploading = Object.values(uploads).some((u) => u.status === 'pending');

  useEffect(() => {
    if (done) top.current?.scrollIntoView({ block: 'start' });
  }, [done]);

  const onUpload = useCallback((slot: number, kind: UploadKind, upload: Upload) => {
    slotsWithUploads.current.add(slot);
    setUploads((current) => ({ ...current, [uploadKey(slot, kind)]: upload }));
  }, []);

  if (done) {
    return (
      <div ref={top}>
        <PrecheckinReceived hotelName={hotelName} />
      </div>
    );
  }

  function addCompanion() {
    const used = new Set(guests.map((g) => g.slot));
    const free = Array.from({ length: capacity }, (_, i) => i).filter((s) => !used.has(s));
    // Um slot que já recebeu foto e foi removido levaria a foto para a pessoa nova.
    const slot = free.find((s) => !slotsWithUploads.current.has(s)) ?? free[0];
    if (slot === undefined) return;
    if (slotsWithUploads.current.has(slot)) {
      setUploads((current) =>
        Object.fromEntries(Object.entries(current).filter(([k]) => !k.startsWith(`${slot}:`))),
      );
    }
    setGuests((current) => [...current, { slot, key: nextKey.current++ }]);
  }

  function removeCompanion(slot: number) {
    setGuests((current) => current.filter((g) => g.slot !== slot));
  }

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    // Foto ainda subindo: o envio espera (o botão já está desabilitado).
    if (uploading) {
      event.preventDefault();
      return;
    }
    formProps.onSubmit(event);
  }

  const companions = guests.filter((g) => g.slot > 0);
  const labelOf = (slot: number) =>
    slot === 0
      ? 'Você (quem preenche)'
      : `Acompanhante ${companions.findIndex((g) => g.slot === slot) + 1}`;
  const documents = (slot: number) =>
    documentsMode === 'OFF' ? null : (
      <DocumentUploads
        token={token}
        slot={slot}
        mode={documentsMode}
        consentVersion={documentsConsentVersion}
        uploads={uploads}
        disabled={pending}
        onUpload={onUpload}
      />
    );
  const sensitive = (slot: number) => (
    <SensitiveFields
      slot={slot}
      domains={domains}
      guardian={slot > 0}
      consentText={sensitiveConsentText}
      fieldErrors={fieldErrors}
    />
  );

  return (
    <form
      {...formProps}
      onSubmit={onSubmit}
      aria-label="Ficha de hóspede"
      className="flex flex-col gap-8"
    >
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
      <section aria-label="Seus dados" data-slot={0} className="flex flex-col gap-8">
        <input type="hidden" name="slots" value={0} />
        <FichaFields
          values={values}
          documents={EMPTY_FICHA_DOCUMENTS}
          checkIn={checkIn}
          countries={countries}
          domains={domains}
          fieldErrors={fieldErrors}
          prefix="g0."
          self
        />
        {documents(0)}
        {sensitive(0)}
      </section>

      {companions.map((guest, i) => (
        <CompanionBlock
          key={guest.key}
          guest={guest}
          index={i + 1}
          others={guests
            .filter((g) => g.slot !== guest.slot)
            .map((g) => ({ slot: g.slot, label: labelOf(g.slot) }))}
          values={values}
          checkIn={checkIn}
          countries={countries}
          domains={domains}
          fieldErrors={fieldErrors}
          sensitive={sensitive(guest.slot)}
          onRemove={() => removeCompanion(guest.slot)}
        >
          {documents(guest.slot)}
        </CompanionBlock>
      ))}

      {capacity > 1 ? (
        <div className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4">
          <p className="text-sm text-pretty" data-field="precheckin-capacity">
            A reserva é para {plural(capacity, 'pessoa', 'pessoas')}. A recepção já cadastrou{' '}
            {registeredCount}.
          </p>
          {guests.length < capacity ? (
            <Button
              type="button"
              variant="outline"
              className="min-h-11 w-full sm:w-fit"
              onClick={addCompanion}
            >
              <UserPlus aria-hidden="true" />
              Adicionar acompanhante
            </Button>
          ) : (
            <p className="text-sm text-muted-foreground">
              Todos os lugares da reserva já estão nesta ficha.
            </p>
          )}
        </div>
      ) : null}

      <div className="flex flex-col gap-1">
        <CheckboxField
          name="consent"
          label={`Autorizo ${hotelName} a usar estes dados para a minha hospedagem.`}
          description={
            <>
              Eles servem para o registro obrigatório de hóspedes (FNRH) e ficam guardados com
              segurança, com os documentos cifrados. Termo versão {consentVersion}.
            </>
          }
          aria-invalid={fieldErrors.consent ? true : undefined}
          aria-describedby={fieldErrors.consent ? 'consent-error' : undefined}
        />
        {fieldErrors.consent ? (
          <FieldErrorText id="consent-error">{fieldErrors.consent}</FieldErrorText>
        ) : null}
      </div>
      <div className="flex flex-col gap-2">
        <SubmitButton
          pending={pending}
          pendingLabel="Enviando..."
          disabled={pending || uploading}
          aria-disabled={pending || uploading}
          className="w-full sm:w-fit"
        >
          {uploading ? WAIT_UPLOAD : 'Enviar ficha'}
        </SubmitButton>
      </div>
    </form>
  );
}
