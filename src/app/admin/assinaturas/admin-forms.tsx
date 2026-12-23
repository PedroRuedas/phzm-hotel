'use client';

import { useActionState, useId } from 'react';

import { FormAlert } from '@/components/form/form-alert';
import { SubmitButton } from '@/components/form/submit-button';
import { Input } from '@/components/ui/input';
import type { ActionResult, ActionState } from '@/lib/action-result';

import { confirmManualPaymentAction, extendTrialAction, setFounderDiscountAction } from './actions';

type AdminAction = (prev: ActionState, formData: FormData) => Promise<ActionResult>;

function useAdminForm(action: AdminAction) {
  return useActionState<ActionState, FormData>(action, null);
}

function Outcome({ state }: { state: ActionState }) {
  if (!state) return null;
  if (!state.ok) return <FormAlert>{state.error}</FormAlert>;
  return (
    <p role="status" className="text-sm text-muted-foreground">
      {state.message}
    </p>
  );
}

const SELECT =
  'h-11 w-full rounded-lg border border-input bg-card px-3 text-base focus-visible:outline-3 focus-visible:outline-offset-1 focus-visible:outline-ring dark:bg-input/30';
const LABEL = 'text-sm font-medium';

export function ManualPaymentForm({
  tenantId,
  hotelName,
  plan,
  suggestedAmount,
  initialIdempotencyKey,
}: {
  tenantId: string;
  hotelName: string;
  plan: string;
  suggestedAmount: string;
  initialIdempotencyKey: string;
}) {
  const [state, formAction, pending] = useActionState(confirmManualPaymentAction, null);
  const idempotencyKey = state?.nextIdempotencyKey ?? initialIdempotencyKey;
  const id = useId();
  return (
    <form
      action={formAction}
      className="flex flex-col gap-3"
      aria-label={`Confirmar pagamento manual de ${hotelName}`}
    >
      <input type="hidden" name="tenantId" value={tenantId} />
      <input type="hidden" name="idempotencyKey" value={idempotencyKey} />
      <div className="grid gap-3 sm:grid-cols-3">
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${id}-plan`} className={LABEL}>
            Plano
          </label>
          <select id={`${id}-plan`} name="plan" defaultValue={plan} className={SELECT}>
            <option value="ESSENCIAL">Essencial</option>
            <option value="POUSADA">Pousada</option>
            <option value="HOTEL">Hotel</option>
          </select>
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${id}-cycle`} className={LABEL}>
            Ciclo
          </label>
          <select id={`${id}-cycle`} name="billingCycle" defaultValue="MONTHLY" className={SELECT}>
            <option value="MONTHLY">Mensal</option>
            <option value="YEARLY">Anual</option>
          </select>
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${id}-amount`} className={LABEL}>
            Valor recebido (R$)
          </label>
          <Input
            id={`${id}-amount`}
            name="amount"
            inputMode="decimal"
            defaultValue={suggestedAmount}
            required
          />
        </div>
      </div>
      <Outcome state={state} />
      <SubmitButton pending={pending} pendingLabel="Confirmando…" className="w-full sm:w-fit">
        Confirmar pagamento manual
      </SubmitButton>
    </form>
  );
}

export function ExtendTrialForm({ tenantId, hotelName }: { tenantId: string; hotelName: string }) {
  const [state, formAction, pending] = useAdminForm(extendTrialAction);
  const id = useId();
  return (
    <form
      action={formAction}
      className="flex flex-col gap-3"
      aria-label={`Estender o teste de ${hotelName}`}
    >
      <input type="hidden" name="tenantId" value={tenantId} />
      <div className="flex flex-col gap-1.5 sm:max-w-48">
        <label htmlFor={`${id}-days`} className={LABEL}>
          Dias a mais (1 a 60)
        </label>
        <Input
          id={`${id}-days`}
          name="days"
          type="number"
          inputMode="numeric"
          min={1}
          max={60}
          defaultValue={7}
          required
        />
      </div>
      <Outcome state={state} />
      <SubmitButton
        pending={pending}
        pendingLabel="Estendendo…"
        variant="outline"
        className="w-full sm:w-fit"
      >
        Estender teste
      </SubmitButton>
    </form>
  );
}

export function FounderForm({
  tenantId,
  hotelName,
  on,
}: {
  tenantId: string;
  hotelName: string;
  on: boolean;
}) {
  const [state, formAction, pending] = useAdminForm(setFounderDiscountAction);
  return (
    <form
      action={formAction}
      className="flex flex-col gap-3"
      aria-label={`Preço de fundador de ${hotelName}`}
    >
      <input type="hidden" name="tenantId" value={tenantId} />
      <input type="hidden" name="on" value={on ? 'false' : 'true'} />
      <Outcome state={state} />
      <SubmitButton
        pending={pending}
        pendingLabel="Salvando…"
        variant="outline"
        className="w-full sm:w-fit"
      >
        {on ? 'Desligar preço de fundador' : 'Ligar preço de fundador (−50%)'}
      </SubmitButton>
    </form>
  );
}
