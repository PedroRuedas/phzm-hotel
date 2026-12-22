'use client';

import { CircleCheck, ClipboardList, TriangleAlert } from 'lucide-react';
import { useRef, useState } from 'react';

import { FICHA_FORM_FIELDS, FichaFields } from '@/components/ficha/ficha-fields';
import { FormAlert } from '@/components/form/form-alert';
import { SubmitButton } from '@/components/form/submit-button';
import { useActionForm } from '@/components/form/use-action-form';
import { Button } from '@/components/ui/button';
import type { DomainOption, FnrhDomains } from '@/modules/guests/fnrh-domains';
import type { GuestFichaView } from '@/modules/guests/ficha';

import { Overlay, type Surface, surfaceForViewport } from '../../mapa/overlay';
import { fichaIncompleteText } from '../_lib/messages';
import { saveFichaAction } from './actions';

export interface FichaContext {
  tenantSlug: string;
  reservationId: string;
  checkIn: string;
  domains: FnrhDomains;
  countries: readonly DomainOption[];
}

function GuestFichaForm({
  context,
  guest,
  onDone,
}: {
  context: FichaContext;
  guest: GuestFichaView;
  onDone: () => void;
}) {
  const { pending, fieldErrors, formAlert, formProps } = useActionForm(
    saveFichaAction.bind(null, context.tenantSlug),
    { fields: FICHA_FORM_FIELDS, onSuccess: onDone },
  );

  return (
    <form {...formProps} aria-label="Ficha do hóspede" className="flex flex-col gap-8">
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
      <input type="hidden" name="reservationId" value={context.reservationId} />
      <input type="hidden" name="guestId" value={guest.guestId} />
      <FichaFields
        values={guest.values}
        documents={guest.documents}
        checkIn={context.checkIn}
        countries={context.countries}
        domains={context.domains}
        stale={guest.status.stale}
        fieldErrors={fieldErrors}
      />
      <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" onClick={onDone}>
          Voltar
        </Button>
        <SubmitButton pending={pending} pendingLabel="Salvando...">
          Salvar ficha
        </SubmitButton>
      </div>
    </form>
  );
}

/** Se a ficha está completa ou o que falta (texto e ícone, nunca só a cor). */
export function FichaStatusLine({ guest }: { guest: GuestFichaView }) {
  const { complete, missing } = guest.status;
  return complete ? (
    <p
      data-field="ficha-status"
      className="flex items-center gap-2 text-sm font-medium text-foreground"
    >
      <CircleCheck aria-hidden="true" className="size-4 shrink-0 text-primary" />
      Ficha completa
    </p>
  ) : (
    <div
      data-field="ficha-status"
      className="flex items-start gap-2 rounded-lg border border-warning bg-warning-soft px-3.5 py-3 text-sm"
    >
      <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      <div className="flex flex-col gap-1">
        <p className="font-medium">{fichaIncompleteText(missing.length)}</p>
        <p className="text-muted-foreground">{missing.join(', ')}.</p>
      </div>
    </div>
  );
}

/**
 * Ficha de um hóspede da reserva (formato FNRH): diz se está completa ou o que falta, e abre o
 * formulário. Ficha incompleta só avisa; nada é bloqueado por ela.
 */
export function GuestFicha({ context, guest }: { context: FichaContext; guest: GuestFichaView }) {
  const [surface, setSurface] = useState<Surface | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const close = () => setSurface(null);

  return (
    <div className="flex flex-col gap-3">
      <FichaStatusLine guest={guest} />
      {guest.anonymized ? (
        <p className="text-sm text-muted-foreground">
          Os dados deste hóspede foram anonimizados e a ficha não pode mais ser editada.
        </p>
      ) : (
        <Button
          ref={button}
          type="button"
          variant="outline"
          className="w-fit"
          onClick={() => setSurface(surfaceForViewport())}
        >
          <ClipboardList aria-hidden="true" />
          {guest.status.complete ? 'Editar ficha' : 'Preencher ficha'}
          <span className="sr-only"> de {guest.values.name}</span>
        </Button>
      )}
      {surface ? (
        <Overlay
          surface={surface}
          title="Ficha do hóspede"
          description="Os dados que a FNRH pede. Dá para salvar incompleta e terminar depois."
          onClose={close}
          returnFocus={() => {
            if (button.current?.isConnected) button.current.focus();
          }}
        >
          <GuestFichaForm context={context} guest={guest} onDone={close} />
        </Overlay>
      ) : null}
    </div>
  );
}
