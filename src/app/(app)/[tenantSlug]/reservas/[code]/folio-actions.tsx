'use client';

import { Banknote, BadgeCheck, CircleX, LogIn, LogOut, UserX } from 'lucide-react';
import { useRef, useState } from 'react';

import { Button } from '@/components/ui/button';

import type { LocalDate } from '@/lib/dates';

import { Overlay, type Surface, surfaceForViewport } from '../../mapa/overlay';
import { type CancelQuote, CancelWithRefundForm } from './cancel-form';
import { DepositForm } from './deposit-form';
import { LIFECYCLE_TITLE, LifecycleForm, type LifecycleKind } from './lifecycle-form';
import { PaymentForm } from './payment-form';

type Panel = { kind: 'pay' | 'cancel' | 'deposit' | LifecycleKind; surface: Surface } | null;

const LIFECYCLE_ICON = { checkIn: LogIn, checkOut: LogOut, noShow: UserX } as const;

/**
 * Ações da ficha: "Fazer check-in", "Fazer check-out", "Marcar não comparecimento",
 * "Confirmar recebimento do sinal", "Registrar pagamento" e "Cancelar reserva", só as que o
 * status, o dia e o papel permitem (o serviço confere de novo). Cada uma confirma num
 * diálogo no desktop e numa folha no celular.
 */
export function FolioActions({
  tenantSlug,
  reservationId,
  balance,
  summary,
  canPay,
  cancel,
  deposit,
  lifecycle,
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
  } | null;
  /** Presente quando o sinal pode ser confirmado (reserva aguardando sinal ou expirada). */
  deposit: { amount: number; expired: boolean } | null;
  /**
   * Check-in, check-out e no-show válidos agora; `paid` é o que fica retido no no-show;
   * `unusedNights` e `canReleasePending` alimentam o dinheiro do check-out.
   */
  lifecycle: {
    canCheckIn: boolean;
    canCheckOut: boolean;
    canMarkNoShow: boolean;
    earlyCheckOut: boolean;
    today: LocalDate;
    paid: number;
    unusedNights: number;
    canReleasePending: boolean;
    /** Algum hóspede a enviar sem ficha pronta para a FNRH (o check-in avisa, sem bloquear). */
    fnrhBlocked: boolean;
  };
}) {
  const [panel, setPanel] = useState<Panel>(null);
  const payButton = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const depositButton = useRef<HTMLButtonElement>(null);
  const lifecycleButton = useRef<HTMLButtonElement>(null);
  const close = () => setPanel(null);
  // Depois de pagar ou cancelar, o botão pode sumir: o foco só volta se ele ainda existir.
  const returnFocus = () => {
    const button =
      panel?.kind === 'cancel'
        ? cancelButton.current
        : panel?.kind === 'deposit'
          ? depositButton.current
          : panel?.kind === 'pay'
            ? payButton.current
            : lifecycleButton.current;
    if (button?.isConnected) button.focus();
  };
  // No máximo um vale por vez: check-in (confirmada no dia) ou check-out (hospedada); o
  // no-show pode aparecer junto do check-in, depois do horário de corte.
  const stepKinds: LifecycleKind[] = [
    ...(lifecycle.canCheckIn ? (['checkIn'] as const) : []),
    ...(lifecycle.canCheckOut ? (['checkOut'] as const) : []),
  ];
  const primaryTaken = stepKinds.length > 0 || deposit !== null;

  if (!canPay && !cancel && !deposit && !lifecycle.canMarkNoShow && stepKinds.length === 0) {
    return null;
  }
  return (
    <>
      <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap">
        {stepKinds.map((kind) => {
          const Icon = LIFECYCLE_ICON[kind];
          return (
            <Button
              key={kind}
              ref={lifecycleButton}
              type="button"
              onClick={() => setPanel({ kind, surface: surfaceForViewport() })}
              className="w-full sm:w-auto"
            >
              <Icon aria-hidden="true" />
              {LIFECYCLE_TITLE[kind]}
            </Button>
          );
        })}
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
            variant={primaryTaken ? 'outline' : 'default'}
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
        {lifecycle.canMarkNoShow ? (
          <Button
            type="button"
            variant="outline"
            ref={stepKinds.length === 0 ? lifecycleButton : undefined}
            onClick={() => setPanel({ kind: 'noShow', surface: surfaceForViewport() })}
            className="w-full sm:w-auto"
          >
            <UserX aria-hidden="true" />
            {LIFECYCLE_TITLE.noShow}
          </Button>
        ) : null}
      </div>
      {panel &&
      (panel.kind === 'checkIn' || panel.kind === 'checkOut' || panel.kind === 'noShow') ? (
        <Overlay
          surface={panel.surface}
          title={LIFECYCLE_TITLE[panel.kind]}
          onClose={close}
          returnFocus={returnFocus}
        >
          <LifecycleForm
            tenantSlug={tenantSlug}
            reservationId={reservationId}
            kind={panel.kind}
            summary={summary}
            early={lifecycle.earlyCheckOut}
            today={lifecycle.today}
            paid={lifecycle.paid}
            fnrhBlocked={lifecycle.fnrhBlocked}
            money={{
              balance,
              unusedNights: lifecycle.unusedNights,
              canReleasePending: lifecycle.canReleasePending,
            }}
            onDone={close}
          />
        </Overlay>
      ) : null}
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
            onDone={close}
          />
        </Overlay>
      ) : null}
    </>
  );
}
