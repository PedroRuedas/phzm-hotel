'use client';

import { CircleCheck, ClipboardList, TriangleAlert } from 'lucide-react';
import { useRef, useState } from 'react';

import { FICHA_FORM_FIELDS, FichaFields } from '@/components/ficha/ficha-fields';
import { FormAlert } from '@/components/form/form-alert';
import { SubmitButton } from '@/components/form/submit-button';
import { useActionForm } from '@/components/form/use-action-form';
import { Button } from '@/components/ui/button';
import type { DomainOption } from '@/modules/guests/fnrh-domains';
import type { FichaView } from '@/modules/guests/ficha';

import { Overlay, type Surface, surfaceForViewport } from '../../mapa/overlay';
import { fichaIncompleteText } from '../_lib/messages';
import { saveFichaAction } from './actions';

function GuestFichaForm({
  tenantSlug,
  view,
  countries,
  onDone,
}: {
  tenantSlug: string;
  view: FichaView;
  countries: readonly DomainOption[];
  onDone: () => void;
}) {
  const { pending, fieldErrors, formAlert, formProps } = useActionForm(
    saveFichaAction.bind(null, tenantSlug),
    { fields: FICHA_FORM_FIELDS, onSuccess: onDone },
  );

  return (
    <form {...formProps} aria-label="Ficha do hóspede" className="flex flex-col gap-8">
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
      <input type="hidden" name="reservationId" value={view.reservationId} />
      <FichaFields
        values={view.values}
        documents={view.documents}
        checkIn={view.checkIn}
        countries={countries}
        domains={view.domains}
        stale={view.status.stale}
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

/**
 * Ficha do hóspede (formato FNRH) na seção "Hóspede" da reserva: diz se está completa ou o que
 * falta, e abre o formulário. Ficha incompleta só avisa; nada é bloqueado por ela.
 */
export function GuestFicha({
  tenantSlug,
  view,
  countries,
}: {
  tenantSlug: string;
  view: FichaView;
  countries: readonly DomainOption[];
}) {
  const [surface, setSurface] = useState<Surface | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const close = () => setSurface(null);
  const { complete, missing } = view.status;

  return (
    <div className="flex flex-col gap-3">
      {complete ? (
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
      )}
      {view.anonymized ? (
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
          {complete ? 'Editar ficha' : 'Preencher ficha'}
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
          <GuestFichaForm
            tenantSlug={tenantSlug}
            view={view}
            countries={countries}
            onDone={close}
          />
        </Overlay>
      ) : null}
    </div>
  );
}
