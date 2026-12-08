'use client';

import { CircleCheck, CircleX, HandCoins } from 'lucide-react';
import { useRef, useState } from 'react';

import { FormAlert } from '@/components/form/form-alert';
import { SelectField } from '@/components/form/select-field';
import { SubmitButton } from '@/components/form/submit-button';
import { TextareaField } from '@/components/form/textarea-field';
import { useActionForm } from '@/components/form/use-action-form';
import { Button } from '@/components/ui/button';
import type { PaymentMethod } from '@/generated/prisma/enums';
import { formatBRL } from '@/lib/money';
import type { FolioRefundRequest } from '@/modules/reservations/folio';

import { Overlay, type Surface, surfaceForViewport } from '../../mapa/overlay';
import { dateTimeIn, refundBasisLabel, refundMethodOptions } from '../_lib/labels';
import { approveRefundAction, rejectRefundAction } from './actions';

type Panel = { kind: 'approve' | 'reject'; surface: Surface } | null;

function ApproveForm({
  tenantSlug,
  request,
  defaultMethod,
  onDone,
}: {
  tenantSlug: string;
  request: FolioRefundRequest;
  defaultMethod: PaymentMethod | null;
  onDone: () => void;
}) {
  const { pending, fieldErrors, formAlert, formProps } = useActionForm(
    approveRefundAction.bind(null, tenantSlug),
    { fields: ['method'], onSuccess: onDone },
  );
  return (
    <form {...formProps} aria-label="Aprovar reembolso" className="flex flex-col gap-5">
      <p className="text-sm leading-relaxed text-muted-foreground">
        O estorno de{' '}
        <strong className="text-foreground tabular-nums">{formatBRL(request.amount)}</strong> fica
        registrado na reserva. A devolução do dinheiro ao hóspede é feita por vocês.
      </p>
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
      <input type="hidden" name="requestId" value={request.id} />
      <SelectField
        label="Forma do estorno"
        name="method"
        defaultValue={defaultMethod ?? 'PIX_MANUAL'}
        options={refundMethodOptions(defaultMethod)}
        error={fieldErrors.method}
      />
      <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" onClick={onDone}>
          Voltar
        </Button>
        <SubmitButton pending={pending} pendingLabel="Aprovando...">
          Aprovar e estornar {formatBRL(request.amount)}
        </SubmitButton>
      </div>
    </form>
  );
}

function RejectForm({
  tenantSlug,
  request,
  onDone,
}: {
  tenantSlug: string;
  request: FolioRefundRequest;
  onDone: () => void;
}) {
  const { pending, fieldErrors, formAlert, formProps } = useActionForm(
    rejectRefundAction.bind(null, tenantSlug),
    { fields: ['reason'], onSuccess: onDone },
  );
  return (
    <form {...formProps} aria-label="Recusar reembolso" className="flex flex-col gap-5">
      <p className="text-sm leading-relaxed text-muted-foreground">
        Nenhum valor é devolvido e a reserva continua cancelada. Conte o motivo: ele fica no
        histórico.
      </p>
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
      <input type="hidden" name="requestId" value={request.id} />
      <TextareaField
        label="Motivo da recusa"
        name="reason"
        maxLength={500}
        required
        error={fieldErrors.reason}
      />
      <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" onClick={onDone}>
          Voltar
        </Button>
        <SubmitButton pending={pending} pendingLabel="Recusando..." variant="destructive">
          Recusar reembolso
        </SubmitButton>
      </div>
    </form>
  );
}

const DECIDED: Record<'APPROVED' | 'REJECTED', { label: string; icon: typeof CircleCheck }> = {
  APPROVED: { label: 'aprovado', icon: CircleCheck },
  REJECTED: { label: 'recusado', icon: CircleX },
};

/**
 * Pedidos de reembolso da reserva. O pendente aparece em destaque: quem aprova (Dono,
 * Gerente) aprova ou recusa ali; a Recepção vê que está aguardando. Os já decididos ficam
 * como histórico curto. Status sempre em texto, não só na cor.
 */
export function RefundRequests({
  tenantSlug,
  requests,
  timezone,
  canApprove,
  defaultMethod,
}: {
  tenantSlug: string;
  requests: readonly FolioRefundRequest[];
  timezone: string;
  canApprove: boolean;
  defaultMethod: PaymentMethod | null;
}) {
  const [panel, setPanel] = useState<Panel>(null);
  const approveButton = useRef<HTMLButtonElement>(null);
  const rejectButton = useRef<HTMLButtonElement>(null);
  const close = () => setPanel(null);
  const returnFocus = () => {
    const button = panel?.kind === 'reject' ? rejectButton.current : approveButton.current;
    if (button?.isConnected) button.focus();
  };
  const pending = requests.find((r) => r.status === 'PENDING');
  const decided = requests.filter((r) => r.status !== 'PENDING');
  if (requests.length === 0) return null;

  return (
    <>
      {pending ? (
        <div
          role="status"
          className="flex flex-col gap-4 rounded-lg border border-warning bg-warning-soft px-3.5 py-3.5 text-sm"
        >
          <p className="flex items-start gap-2">
            <HandCoins aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
            <span className="flex flex-col gap-1">
              <span>
                Reembolso de <strong className="tabular-nums">{formatBRL(pending.amount)}</strong>{' '}
                aguardando aprovação, pedido em{' '}
                <span className="tabular-nums">{dateTimeIn(pending.createdAt, timezone)}</span>.
              </span>
              <span className="font-medium">{refundBasisLabel(pending)}</span>
              <span className="text-muted-foreground">Motivo: {pending.reason}</span>
              {canApprove ? null : (
                <span>O gerente ou o dono aprovam. O dinheiro só sai depois disso.</span>
              )}
            </span>
          </p>
          {canApprove ? (
            <div className="flex flex-col gap-3 sm:flex-row">
              <Button
                ref={approveButton}
                type="button"
                onClick={() => setPanel({ kind: 'approve', surface: surfaceForViewport() })}
                className="w-full sm:w-auto"
              >
                <CircleCheck aria-hidden="true" />
                Aprovar reembolso
              </Button>
              <Button
                ref={rejectButton}
                type="button"
                variant="outline"
                onClick={() => setPanel({ kind: 'reject', surface: surfaceForViewport() })}
                className="w-full sm:w-auto"
              >
                <CircleX aria-hidden="true" />
                Recusar
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
      {decided.length > 0 ? (
        <ul aria-label="Pedidos de reembolso decididos" className="flex flex-col gap-1.5 text-sm">
          {decided.map((r) => {
            const d = DECIDED[r.status as 'APPROVED' | 'REJECTED'];
            const Icon = d.icon;
            return (
              <li key={r.id} className="flex items-start gap-2 text-muted-foreground">
                <Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
                <span>
                  Reembolso de <span className="tabular-nums">{formatBRL(r.amount)}</span> {d.label}
                  {r.decidedAt ? (
                    <>
                      {' '}
                      em <span className="tabular-nums">{dateTimeIn(r.decidedAt, timezone)}</span>
                    </>
                  ) : null}
                  . {refundBasisLabel(r)}.
                  {r.status === 'REJECTED' && r.decisionReason ? (
                    <span className="block">Motivo da recusa: {r.decisionReason}</span>
                  ) : null}
                </span>
              </li>
            );
          })}
        </ul>
      ) : null}
      {panel?.kind === 'approve' && pending ? (
        <Overlay
          surface={panel.surface}
          title="Aprovar reembolso"
          onClose={close}
          returnFocus={returnFocus}
        >
          <ApproveForm
            tenantSlug={tenantSlug}
            request={pending}
            defaultMethod={defaultMethod}
            onDone={close}
          />
        </Overlay>
      ) : null}
      {panel?.kind === 'reject' && pending ? (
        <Overlay
          surface={panel.surface}
          title="Recusar reembolso"
          onClose={close}
          returnFocus={returnFocus}
        >
          <RejectForm tenantSlug={tenantSlug} request={pending} onDone={close} />
        </Overlay>
      ) : null}
    </>
  );
}
