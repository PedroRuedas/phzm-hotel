'use client';

import { BellOff, MessageCircle } from 'lucide-react';

import { FormAlert } from '@/components/form/form-alert';
import { SubmitButton } from '@/components/form/submit-button';
import { useActionForm } from '@/components/form/use-action-form';
import type { GuestFichaView } from '@/modules/guests/ficha';

import { setWhatsappOptInAction } from './actions';
import type { FichaContext } from './guest-ficha-form';

const STATE_TEXT: Record<GuestFichaView['whatsapp'], string> = {
  OPTED_IN: 'Autorizou avisos pelo WhatsApp.',
  OPTED_OUT: 'Pediu para parar as mensagens pelo WhatsApp.',
  NONE: 'Ainda não autorizou avisos pelo WhatsApp.',
};

/**
 * Autorização de avisos pelo WhatsApp do hóspede, na ficha: a situação em texto (nunca só cor) e
 * um botão, "O hóspede autorizou avisos pelo WhatsApp" ou "Parar mensagens pelo WhatsApp".
 */
export function WhatsappConsentSection({
  context,
  guest,
}: {
  context: FichaContext;
  guest: GuestFichaView;
}) {
  const { pending, formAlert, formProps } = useActionForm(
    setWhatsappOptInAction.bind(null, context.tenantSlug),
  );
  const optedIn = guest.whatsapp === 'OPTED_IN';

  return (
    <form
      {...formProps}
      aria-label="Avisos pelo WhatsApp"
      data-field="whatsapp-consent"
      className="flex flex-col gap-2"
    >
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
      <input type="hidden" name="reservationId" value={context.reservationId} />
      <input type="hidden" name="guestId" value={guest.guestId} />
      <input type="hidden" name="optIn" value={optedIn ? 'false' : 'true'} />
      <p className="flex items-center gap-2 text-sm" data-field="whatsapp-consent-state">
        <MessageCircle aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        {STATE_TEXT[guest.whatsapp]}
      </p>
      <SubmitButton
        pending={pending}
        pendingLabel="Salvando..."
        variant={optedIn ? 'ghost' : 'outline'}
        className="h-auto min-h-11 w-fit max-w-full py-2 whitespace-normal"
      >
        {optedIn ? (
          <>
            <BellOff aria-hidden="true" />
            Parar mensagens pelo WhatsApp
          </>
        ) : (
          'O hóspede autorizou avisos pelo WhatsApp'
        )}
      </SubmitButton>
    </form>
  );
}
