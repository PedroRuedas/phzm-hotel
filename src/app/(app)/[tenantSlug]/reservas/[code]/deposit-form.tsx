'use client';

import { TriangleAlert } from 'lucide-react';

import { FormAlert } from '@/components/form/form-alert';
import { SelectField } from '@/components/form/select-field';
import { SubmitButton } from '@/components/form/submit-button';
import { TextField } from '@/components/form/text-field';
import { useActionForm } from '@/components/form/use-action-form';
import { Button } from '@/components/ui/button';
import { centsToInput, formatBRL } from '@/lib/money';

import { confirmDepositAction } from '../actions';
import { DESK_METHODS, PAYMENT_METHODS } from '../_lib/labels';

const FIELDS = ['method', 'amount'] as const;

/**
 * Confirmar o recebimento do sinal: forma (padrão: Pix conferido) e valor (padrão: o sinal
 * combinado). Reserva expirada só volta se o quarto ainda estiver livre; o aviso vem antes.
 */
export function DepositForm({
  tenantSlug,
  reservationId,
  depositAmount,
  expired,
  onDone,
}: {
  tenantSlug: string;
  reservationId: string;
  /** Centavos. */
  depositAmount: number;
  expired: boolean;
  onDone: () => void;
}) {
  const { pending, fieldErrors, formAlert, formProps } = useActionForm(
    confirmDepositAction.bind(null, tenantSlug),
    { fields: FIELDS, onSuccess: onDone },
  );

  return (
    <form {...formProps} aria-label="Confirmar sinal" className="flex flex-col gap-5">
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
      {expired ? (
        <p
          role="note"
          className="flex items-start gap-2 rounded-lg border border-warning bg-warning-soft px-3.5 py-3 text-sm text-foreground"
        >
          <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          <span>
            O prazo desta reserva venceu. Ela volta a valer se o quarto ainda estiver livre nessas
            datas; se já foi ocupado, nada é gravado.
          </span>
        </p>
      ) : null}
      <input type="hidden" name="reservationId" value={reservationId} />
      <SelectField
        label="Forma de pagamento"
        name="method"
        defaultValue="PIX_MANUAL"
        options={DESK_METHODS.map((m) => ({ value: m, label: PAYMENT_METHODS[m] }))}
        error={fieldErrors.method}
      />
      <TextField
        label="Valor recebido"
        name="amount"
        prefix="R$"
        inputMode="decimal"
        autoComplete="off"
        defaultValue={depositAmount > 0 ? centsToInput(depositAmount) : ''}
        description={
          depositAmount > 0 ? `Sinal combinado: ${formatBRL(depositAmount)}.` : undefined
        }
        error={fieldErrors.amount}
        className="tabular-nums"
      />
      <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" onClick={onDone}>
          Voltar
        </Button>
        <SubmitButton pending={pending} pendingLabel="Confirmando...">
          Confirmar sinal
        </SubmitButton>
      </div>
    </form>
  );
}
