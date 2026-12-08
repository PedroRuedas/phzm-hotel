'use client';

import { Banknote, BadgeCheck, CircleX } from 'lucide-react';
import { useRef, useState } from 'react';

import { Button } from '@/components/ui/button';

import type { PaymentMethod } from '@/generated/prisma/enums';

import { Overlay, type Surface, surfaceForViewport } from '../../mapa/overlay';
import { type CancelQuote, CancelWithRefundForm } from './cancel-form';
import { DepositForm } from './deposit-form';
import { PaymentForm } from './payment-form';

type Panel = { kind: 'pay' | 'cancel' | 'deposit'; surface: Surface } | null;

/**
 * Ações da ficha: "Confirmar recebimento do sinal", "Registrar pagamento" e "Cancelar
 * reserva", só as que o status e o papel permitem (o serviço confere de novo). Diálogo no
 * desktop, folha no celular.
 */
export function FolioActions({
  tenantSlug,
  reservationId,
  balance,
  summary,
  canPay,
  cancel,
  deposit,
}: {
  tenantSlug: string;
  reservationId: string;
  balance: number;
  summary: string;
  canPay: boolean;
  /** Presente quando o status aceita cancelamento: as prévias do reembolso e quem aprova. */
  cancel: {
    quotes: { guest: CancelQuote; hotel: CancelQuote };
    canApprove: boolean;
    defaultMethod: PaymentMethod | null;
  } | null;
  /** Presente quando o sinal pode ser confirmado (reserva aguardando sinal ou expirada). */
  deposit: { amount: number; expired: boolean } | null;
}) {
  const [panel, setPanel] = useState<Panel>(null);
  const payButton = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const depositButton = useRef<HTMLButtonElement>(null);
  const close = () => setPanel(null);
  // Depois de pagar ou cancelar, o botão pode sumir: o foco só volta se ele ainda existir.
  const returnFocus = () => {
    const button =
      panel?.kind === 'cancel'
        ? cancelButton.current
        : panel?.kind === 'deposit'
          ? depositButton.current
          : payButton.current;
    if (button?.isConnected) button.focus();
  };

  if (!canPay && !cancel && !deposit) return null;
  return (
    <>
      <div className="flex flex-col gap-3 sm:flex-row">
        {deposit ? (
          <Button
            ref={depositButton}
            type="button"
            onClick={() => setPanel({ kind: 'deposit', surface: surfaceForViewport() })}
            className="w-full sm:w-auto"
          >
            <BadgeCheck aria-hidden="true" />
            Confirmar recebimento do sinal
          </Button>
        ) : null}
        {canPay ? (
          <Button
            ref={payButton}
            type="button"
            variant={deposit ? 'outline' : 'default'}
            onClick={() => setPanel({ kind: 'pay', surface: surfaceForViewport() })}
            className="w-full sm:w-auto"
          >
            <Banknote aria-hidden="true" />
            Registrar pagamento
          </Button>
        ) : null}
        {cancel ? (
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
      {panel?.kind === 'deposit' && deposit ? (
        <Overlay
          surface={panel.surface}
          title="Confirmar recebimento do sinal"
          onClose={close}
          returnFocus={returnFocus}
        >
          <DepositForm
            tenantSlug={tenantSlug}
            reservationId={reservationId}
            depositAmount={deposit.amount}
            expired={deposit.expired}
            onDone={close}
          />
        </Overlay>
      ) : null}
      {panel?.kind === 'cancel' && cancel ? (
        <Overlay
          surface={panel.surface}
          title="Cancelar reserva"
          onClose={close}
          returnFocus={returnFocus}
        >
          <CancelWithRefundForm
            tenantSlug={tenantSlug}
            reservationId={reservationId}
            summary={summary}
            quotes={cancel.quotes}
            canApprove={cancel.canApprove}
            defaultMethod={cancel.defaultMethod}
            onDone={close}
          />
        </Overlay>
      ) : null}
    </>
  );
}
