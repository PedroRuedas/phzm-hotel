'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';

import { FormAlert } from '@/components/form/form-alert';
import { SelectField } from '@/components/form/select-field';
import { TextField } from '@/components/form/text-field';
import { SubmitButton } from '@/components/form/submit-button';
import { useActionForm } from '@/components/form/use-action-form';

import { refundMethodOptions } from '../_lib/labels';
import {
  refundCreditAction,
  refundOrphanAction,
  registerManualRefundAction,
  retryRefundAction,
} from './actions';

export function OrphanRefundForm({
  tenantSlug,
  paymentId,
  amount,
}: {
  tenantSlug: string;
  paymentId: string;
  amount: number;
}) {
  const router = useRouter();
  const { pending, fieldErrors, formAlert, formProps } = useActionForm(
    refundOrphanAction.bind(null, tenantSlug),
  );
  const changed = fieldErrors.expectedRefund;
  useEffect(() => {
    if (changed) router.refresh();
  }, [changed, router]);

  return (
    <form {...formProps} className="flex flex-col items-start gap-2">
      <input type="hidden" name="paymentId" value={paymentId} />
      <input type="hidden" name="expectedAmount" value={amount} />
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
      <SubmitButton pending={pending} pendingLabel="Estornando..." variant="outline">
        Estornar Pix
      </SubmitButton>
    </form>
  );
}

function RetryRefundForm({ tenantSlug, refundId }: { tenantSlug: string; refundId: string }) {
  const { pending, formAlert, formProps } = useActionForm(retryRefundAction.bind(null, tenantSlug));
  return (
    <form {...formProps} className="flex flex-col items-start gap-2">
      <input type="hidden" name="refundPaymentId" value={refundId} />
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
      <SubmitButton pending={pending} pendingLabel="Tentando de novo..." variant="outline">
        Tentar de novo
      </SubmitButton>
    </form>
  );
}

export function FailedRefundForms({
  tenantSlug,
  refundId,
  canRetry,
}: {
  tenantSlug: string;
  refundId: string;
  canRetry: boolean;
}) {
  const { pending, fieldErrors, formAlert, formProps } = useActionForm(
    registerManualRefundAction.bind(null, tenantSlug),
    { fields: ['method'] },
  );
  return (
    <div className="flex flex-col items-start gap-2">
      {canRetry ? <RetryRefundForm tenantSlug={tenantSlug} refundId={refundId} /> : null}
      <details className="w-full">
        <summary className="w-fit cursor-pointer rounded-lg px-2 py-3 text-sm font-medium focus-visible:outline-2 focus-visible:outline-ring">
          Registrar devolução manual
        </summary>
        <form {...formProps} className="flex max-w-sm flex-col items-start gap-3 py-2">
          <input type="hidden" name="refundPaymentId" value={refundId} />
          {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
          <SelectField
            label="Forma da devolução"
            name="method"
            defaultValue="PIX_MANUAL"
            options={refundMethodOptions()}
            description="Registre depois de devolver o valor ao hóspede."
            error={fieldErrors.method}
          />
          <SubmitButton pending={pending} pendingLabel="Registrando...">
            Confirmar registro
          </SubmitButton>
        </form>
      </details>
    </div>
  );
}

/** "Devolver crédito": o hóspede pagou mais que diárias + consumos. */
export function CreditRefundForm({
  tenantSlug,
  reservationId,
  ceiling,
}: {
  tenantSlug: string;
  reservationId: string;
  ceiling: number;
}) {
  const { pending, fieldErrors, formAlert, formProps } = useActionForm(
    refundCreditAction.bind(null, tenantSlug),
    { fields: ['amount', 'method'] },
  );
  return (
    <details className="w-full">
      <summary className="inline-flex min-h-11 w-fit cursor-pointer items-center rounded-lg border border-border px-4 text-sm font-medium focus-visible:outline-2 focus-visible:outline-ring">
        Devolver crédito
      </summary>
      <form {...formProps} className="flex max-w-sm flex-col items-start gap-3 py-3">
        <input type="hidden" name="reservationId" value={reservationId} />
        {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
        <TextField
          label="Valor a devolver"
          name="amount"
          prefix="R$"
          inputMode="decimal"
          autoComplete="off"
          defaultValue={(ceiling / 100).toFixed(2).replace('.', ',')}
          description="No máximo o crédito do hóspede."
          error={fieldErrors.amount}
          className="tabular-nums"
        />
        <SelectField
          label="Forma da devolução"
          name="method"
          defaultValue="PIX_MANUAL"
          options={refundMethodOptions()}
          description="Registre depois de devolver o valor ao hóspede."
          error={fieldErrors.method}
        />
        <SubmitButton pending={pending} pendingLabel="Devolvendo...">
          Confirmar devolução
        </SubmitButton>
      </form>
    </details>
  );
}
