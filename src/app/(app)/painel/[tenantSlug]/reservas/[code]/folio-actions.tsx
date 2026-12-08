'use client';

import { Banknote, CircleX } from 'lucide-react';
import { useRef, useState } from 'react';

import { Button } from '@/components/ui/button';

import { Overlay, type Surface, surfaceForViewport } from '../../mapa/overlay';
import { CancelForm } from '../../mapa/panel-forms';
import { cancelFromFolioAction } from '../actions';
import { PaymentForm } from './payment-form';

type Panel = { kind: 'pay' | 'cancel'; surface: Surface } | null;

/**
 * Ações da ficha: "Registrar pagamento" e "Cancelar reserva", só as que o status e o papel
 * permitem (o serviço confere de novo). Diálogo no desktop, folha no celular.
 */
export function FolioActions({
  tenantSlug,
  reservationId,
  balance,
  summary,
  canPay,
  canCancel,
}: {
  tenantSlug: string;
  reservationId: string;
  balance: number;
  summary: string;
  canPay: boolean;
  canCancel: boolean;
}) {
  const [panel, setPanel] = useState<Panel>(null);
  const payButton = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const close = () => setPanel(null);
  // Depois de pagar ou cancelar, o botão pode sumir: o foco só volta se ele ainda existir.
  const returnFocus = () => {
    const button = panel?.kind === 'cancel' ? cancelButton.current : payButton.current;
    if (button?.isConnected) button.focus();
  };

  if (!canPay && !canCancel) return null;
  return (
    <>
      <div className="flex flex-col gap-3 sm:flex-row">
        {canPay ? (
          <Button
            ref={payButton}
            type="button"
            onClick={() => setPanel({ kind: 'pay', surface: surfaceForViewport() })}
            className="w-full sm:w-auto"
          >
            <Banknote aria-hidden="true" />
            Registrar pagamento
          </Button>
        ) : null}
        {canCancel ? (
          <Button
            type="button"
            variant="destructive"
            ref={cancelButton}
            onClick={() => setPanel({ kind: 'cancel', surface: surfaceForViewport() })}
            className="w-full sm:w-auto"
          >
            <CircleX aria-hidden="true" />
            Cancelar reserva
          </Button>
        ) : null}
      </div>
      {panel?.kind === 'pay' ? (
        <Overlay
          surface={panel.surface}
          title="Registrar pagamento"
          onClose={close}
          returnFocus={returnFocus}
        >
          <PaymentForm
            tenantSlug={tenantSlug}
            reservationId={reservationId}
            balance={balance}
            onDone={close}
          />
        </Overlay>
      ) : null}
      {panel?.kind === 'cancel' ? (
        <Overlay
          surface={panel.surface}
          title="Cancelar reserva"
          onClose={close}
          returnFocus={returnFocus}
        >
          <CancelForm
            tenantSlug={tenantSlug}
            reservationId={reservationId}
            summary={summary}
            onDone={close}
            action={cancelFromFolioAction}
          />
        </Overlay>
      ) : null}
    </>
  );
}
