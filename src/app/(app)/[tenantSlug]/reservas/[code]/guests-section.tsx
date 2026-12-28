'use client';

import { UserMinus, UserPlus } from 'lucide-react';
import { useRef, useState } from 'react';

import { FICHA_FORM_FIELDS, FichaFields, type FichaValues } from '@/components/ficha/ficha-fields';
import { FormAlert } from '@/components/form/form-alert';
import { SelectField } from '@/components/form/select-field';
import { SubmitButton } from '@/components/form/submit-button';
import { useActionForm } from '@/components/form/use-action-form';
import { Button } from '@/components/ui/button';
import type { GuestFichaView } from '@/modules/guests/ficha';

import { Overlay, type Surface, surfaceForViewport } from '../../mapa/overlay';
import { addCompanionAction, removeCompanionAction } from './actions';
import { type DeskDocument, GuestDocuments } from './guest-documents';
import { type FichaContext, GuestFicha } from './guest-ficha-form';
import { SensitiveSection } from './sensitive-section';
import { WhatsappConsentSection } from './whatsapp-consent-section';

function emptyValues(travelReason: string, transportMode: string): FichaValues {
  return {
    name: '',
    socialName: '',
    phone: '',
    email: '',
    nationalityCountry: '',
    residenceCountry: '',
    gender: '',
    documentType: '',
    zipCode: '',
    street: '',
    number: '',
    complement: '',
    district: '',
    cityCode: '',
    cityName: '',
    state: '',
    birthDate: '',
    travelReason,
    transportMode,
  };
}

function AddCompanionForm({
  context,
  guests,
  onDone,
}: {
  context: FichaContext;
  guests: readonly GuestFichaView[];
  onDone: () => void;
}) {
  const { pending, fieldErrors, formAlert, formProps } = useActionForm(
    addCompanionAction.bind(null, context.tenantSlug),
    { fields: [...FICHA_FORM_FIELDS, 'guardianGuestId'], onSuccess: onDone },
  );
  const primary = guests.find((g) => g.isPrimary);
  const guardians = guests.filter((g) => !g.anonymized);

  return (
    <form {...formProps} aria-label="Novo acompanhante" className="flex flex-col gap-8">
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
      <input type="hidden" name="reservationId" value={context.reservationId} />
      <FichaFields
        values={emptyValues(
          primary?.values.travelReason ?? '',
          primary?.values.transportMode ?? '',
        )}
        documents={{ cpf: null, documentNumber: null, guardianDocument: null }}
        checkIn={context.checkIn}
        countries={context.countries}
        domains={context.domains}
        fieldErrors={fieldErrors}
      />
      <SelectField
        label="Responsável (se for menor de idade)"
        name="guardianGuestId"
        defaultValue=""
        options={[
          { value: '', label: 'Ninguém da reserva' },
          ...guardians.map((g) => ({ value: g.guestId, label: g.values.name })),
        ]}
        description="Se o responsável não está na reserva, informe o documento dele na ficha."
        error={fieldErrors.guardianGuestId}
      />
      <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" onClick={onDone}>
          Voltar
        </Button>
        <SubmitButton pending={pending} pendingLabel="Salvando...">
          Adicionar acompanhante
        </SubmitButton>
      </div>
    </form>
  );
}

function RemoveCompanionForm({
  context,
  guest,
  onDone,
}: {
  context: FichaContext;
  guest: GuestFichaView;
  onDone: () => void;
}) {
  const { pending, formAlert, formProps } = useActionForm(
    removeCompanionAction.bind(null, context.tenantSlug),
    { onSuccess: onDone },
  );
  return (
    <form {...formProps} aria-label="Remover acompanhante" className="flex flex-col gap-6">
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
      <input type="hidden" name="reservationId" value={context.reservationId} />
      <input type="hidden" name="guestId" value={guest.guestId} />
      <p className="text-sm leading-relaxed">
        {guest.values.name} sai da reserva e os dados dele são apagados, inclusive as fotos de
        documento. Isso não dá para desfazer.
      </p>
      <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" onClick={onDone}>
          Voltar
        </Button>
        <SubmitButton pending={pending} pendingLabel="Removendo..." variant="destructive">
          Remover da reserva
        </SubmitButton>
      </div>
    </form>
  );
}

type Open = { kind: 'add' } | { kind: 'remove'; guest: GuestFichaView };

/**
 * Hóspedes da reserva na ficha: uma ficha por hóspede (o principal primeiro), "Adicionar
 * acompanhante" até o limite de adultos e crianças, e "Remover" para acompanhante que ainda não
 * foi ao governo (FNRH).
 */
export function GuestsSection({
  context,
  guests,
  capacity,
  canViewDocuments,
  documents,
}: {
  context: FichaContext;
  guests: readonly GuestFichaView[];
  capacity: number;
  /** `guests.view_documents`: só então aparecem os dados opcionais (raça e deficiência). */
  canViewDocuments: boolean;
  /**
   * Fotos de documento por hóspede (`guests.view_documents`); `null` esconde a seção. `code` e
   * `configured` (o servidor tem storage) vêm junto.
   */
  documents: {
    code: string;
    configured: boolean;
    byGuest: Readonly<Record<string, readonly DeskDocument[]>>;
  } | null;
}) {
  const [open, setOpen] = useState<Open | null>(null);
  const [surface, setSurface] = useState<Surface | null>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const close = () => {
    setOpen(null);
    setSurface(null);
  };
  const show = (next: Open, button: HTMLButtonElement) => {
    opener.current = button;
    setOpen(next);
    setSurface(surfaceForViewport());
  };
  const primaryAnonymized = guests.find((g) => g.isPrimary)?.anonymized ?? false;
  const full = guests.length >= capacity;

  return (
    <div className="flex flex-col gap-4">
      <h3 className="text-base font-semibold">
        Hóspedes da reserva{' '}
        <span className="font-normal text-muted-foreground tabular-nums">
          ({guests.length} de {capacity})
        </span>
      </h3>
      <ul className="flex flex-col gap-4">
        {guests.map((guest) => (
          <li
            key={guest.guestId}
            data-field="reservation-guest"
            className="flex flex-col gap-3 rounded-lg border border-border p-4"
          >
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <p className="font-medium break-words">{guest.values.name}</p>
              <span className="text-sm text-muted-foreground">
                {guest.isPrimary ? 'Principal' : 'Acompanhante'}
              </span>
            </div>
            <GuestFicha context={context} guest={guest} />
            {documents ? (
              <GuestDocuments
                context={{ ...context, code: documents.code, configured: documents.configured }}
                guest={guest}
                documents={documents.byGuest[guest.guestId] ?? []}
              />
            ) : null}
            {guest.anonymized ? null : <WhatsappConsentSection context={context} guest={guest} />}
            {canViewDocuments && (guest.hasSensitive || !guest.anonymized) ? (
              <SensitiveSection context={context} guest={guest} />
            ) : null}
            {!guest.isPrimary && !guest.anonymized && !guest.sentToFnrh ? (
              <Button
                type="button"
                variant="ghost"
                className="min-h-11 w-fit"
                onClick={(e) => show({ kind: 'remove', guest }, e.currentTarget)}
              >
                <UserMinus aria-hidden="true" />
                Remover<span className="sr-only"> {guest.values.name}</span>
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      {primaryAnonymized ? null : full ? (
        <p className="text-sm text-muted-foreground">
          Todos os hóspedes desta reserva já estão cadastrados.
        </p>
      ) : (
        <Button
          type="button"
          variant="outline"
          className="min-h-11 w-fit"
          onClick={(e) => show({ kind: 'add' }, e.currentTarget)}
        >
          <UserPlus aria-hidden="true" />
          Adicionar acompanhante
        </Button>
      )}
      {open && surface ? (
        <Overlay
          surface={surface}
          title={open.kind === 'add' ? 'Novo acompanhante' : 'Remover acompanhante'}
          description={
            open.kind === 'add'
              ? 'A mesma ficha do hóspede principal. Dá para salvar incompleta e terminar depois.'
              : 'Só dá para remover antes de a ficha ir ao governo.'
          }
          onClose={close}
          returnFocus={() => {
            if (opener.current?.isConnected) opener.current.focus();
          }}
        >
          {open.kind === 'add' ? (
            <AddCompanionForm context={context} guests={guests} onDone={close} />
          ) : (
            <RemoveCompanionForm context={context} guest={open.guest} onDone={close} />
          )}
        </Overlay>
      ) : null}
    </div>
  );
}
