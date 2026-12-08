'use client';

import { TriangleAlert } from 'lucide-react';
import { useState } from 'react';

import { FormAlert } from '@/components/form/form-alert';
import { SelectField } from '@/components/form/select-field';
import { SubmitButton } from '@/components/form/submit-button';
import { TextField } from '@/components/form/text-field';
import { useActionForm } from '@/components/form/use-action-form';
import { Button } from '@/components/ui/button';
import { centsToInput, formatBRL, parseBRL } from '@/lib/money';

import { recordPaymentAction } from '../actions';
import { DESK_KINDS, DESK_METHODS, PAYMENT_KINDS, PAYMENT_METHODS } from '../_lib/labels';

const FIELDS = ['method', 'kind', 'amount'] as const;

function cents(text: string): number | null {
  try {
    return parseBRL(text);
  } catch {
    return null;
  }
}

/**
 * Registrar pagamento do balcão: forma, tipo e valor (padrão: o saldo, se houver). Valor
 * acima do saldo é aceito (o hóspede fica com crédito); o aviso aparece antes de enviar.
 */
export function PaymentForm({
  tenantSlug,
  reservationId,
  balance,
  onDone,
}: {
  tenantSlug: string;
  reservationId: string;
  /** Centavos (pode ser 0 ou negativo, se já houver crédito). */
  balance: number;
  onDone: () => void;
}) {
  const { pending, fieldErrors, formAlert, formProps } = useActionForm(
    recordPaymentAction.bind(null, tenantSlug),
    { fields: FIELDS, onSuccess: onDone },
  );
  const [amount, setAmount] = useState(balance > 0 ? centsToInput(balance) : '');
  const typed = cents(amount);
  const credit = typed !== null && typed > 0 ? typed - Math.max(balance, 0) : 0;

  return (
    <form {...formProps} aria-label="Registrar pagamento" className="flex flex-col gap-5">
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
      <input type="hidden" name="reservationId" value={reservationId} />
      <SelectField
        label="Forma de pagamento"
        name="method"
        defaultValue="CASH"
        options={DESK_METHODS.map((m) => ({ value: m, label: PAYMENT_METHODS[m] }))}
        error={fieldErrors.method}
      />
      <SelectField
        label="Tipo"
        name="kind"
        defaultValue="BALANCE"
        options={DESK_KINDS.map((k) => ({ value: k, label: PAYMENT_KINDS[k] }))}
        error={fieldErrors.kind}
      />
      <TextField
        label="Valor"
        name="amount"
        prefix="R$"
        inputMode="decimal"
        autoComplete="off"
        value={amount}
        onChange={(event) => setAmount(event.target.value)}
        description={balance > 0 ? `Saldo em aberto: ${formatBRL(balance)}.` : undefined}
        error={fieldErrors.amount}
        className="tabular-nums"
      />
      {credit > 0 ? (
        <p
          role="status"
          className="flex items-start gap-2 rounded-lg border border-warning bg-warning-soft px-3.5 py-3 text-sm text-foreground"
        >
          <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          <span>Acima do saldo: o hóspede fica com {formatBRL(credit)} de crédito.</span>
        </p>
      ) : null}
      <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" onClick={onDone}>
          Voltar
        </Button>
        <SubmitButton pending={pending} pendingLabel="Registrando...">
          Registrar
        </SubmitButton>
      </div>
    </form>
  );
}
