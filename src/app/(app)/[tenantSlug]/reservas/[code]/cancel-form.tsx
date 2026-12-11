'use client';

import { HandCoins, Info } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';

import { CheckboxField } from '@/components/form/checkbox-field';
import { FormAlert } from '@/components/form/form-alert';
import { SelectField } from '@/components/form/select-field';
import { SubmitButton } from '@/components/form/submit-button';
import { TextareaField } from '@/components/form/textarea-field';
import { useActionForm } from '@/components/form/use-action-form';
import { Button } from '@/components/ui/button';
import type { PaymentMethod } from '@/generated/prisma/enums';
import { formatBRL } from '@/lib/money';

import { cancelFromFolioAction } from '../actions';
import type { RefundMethodChoice } from '../_lib/labels';

const FIELDS = ['reason', 'refundMethod'] as const;

export interface CancelQuote {
  paid: number;
  methods: RefundMethodChoice;
  refund: { amount: number; pct: number; free: boolean };
}

/** Uma frase do reembolso, sem depender só da cor: o valor e o porquê. */
function refundLine(quote: CancelQuote, byHotel: boolean): string {
  if (quote.paid <= 0) return 'Nada foi pago nesta reserva: é só cancelar.';
  if (quote.refund.amount <= 0) {
    return 'Pela política desta reserva, não há reembolso agora.';
  }
  if (byHotel) return 'Como quem cancela é o hotel, o hóspede recebe tudo de volta.';
  return quote.refund.free
    ? 'Dentro do prazo de cancelamento grátis: o hóspede recebe tudo de volta.'
    : `Fora do prazo grátis: a política devolve ${quote.refund.pct}% do que foi pago.`;
}

/**
 * Cancelar pela ficha: mostra o pago e o reembolso pela política (calculado hoje, no fuso do
 * hotel), com a opção "Cancelado pelo hotel" (100%). Quem aprova escolhe a forma do estorno;
 * a Recepção deixa o reembolso para aprovação. O servidor recalcula tudo ao confirmar.
 */
export function CancelWithRefundForm({
  tenantSlug,
  reservationId,
  summary,
  quotes,
  canApprove,
  onDone,
}: {
  tenantSlug: string;
  reservationId: string;
  summary: string;
  /** Prévias pelo hóspede e pelo hotel. */
  quotes: { guest: CancelQuote; hotel: CancelQuote };
  canApprove: boolean;
  onDone: () => void;
}) {
  const [byHotel, setByHotel] = useState(false);
  const [selectedMethod, setSelectedMethod] = useState<PaymentMethod>();
  const { pending, fieldErrors, formAlert, formProps } = useActionForm(
    cancelFromFolioAction.bind(null, tenantSlug),
    { fields: FIELDS, onSuccess: onDone },
  );
  const quote = byHotel ? quotes.hotel : quotes.guest;
  const refund = quote.refund.amount;
  const { options, defaultMethod } = quote.methods;
  const method =
    selectedMethod && options.some((option) => option.value === selectedMethod)
      ? selectedMethod
      : defaultMethod;
  // O valor mudou desde que a ficha abriu (virou o dia, entrou um pagamento): recarrega as
  // prévias do servidor; o alerta diz o valor novo e a pessoa confirma de novo.
  const router = useRouter();
  const refundChanged = fieldErrors.expectedRefund;
  useEffect(() => {
    if (refundChanged) router.refresh();
  }, [refundChanged, router]);

  return (
    <form {...formProps} aria-label="Cancelar reserva" className="flex flex-col gap-5">
      <p className="text-sm leading-relaxed text-muted-foreground">
        {summary}. O quarto volta a ficar livre nessas datas. Isso não pode ser desfeito.
      </p>
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
      <input type="hidden" name="reservationId" value={reservationId} />
      {/* O valor que a pessoa está vendo; o servidor só grava se for o mesmo que ele calcula. */}
      <input type="hidden" name="expectedRefund" value={refund} />

      <CheckboxField
        label="Cancelado pelo hotel"
        name="byHotel"
        checked={byHotel}
        onChange={(e) => setByHotel(e.currentTarget.checked)}
        description="Overbooking, manutenção ou outro motivo nosso: o hóspede recebe 100% do que pagou."
      />

      <section
        aria-label="Reembolso"
        aria-live="polite"
        className="flex flex-col gap-3 rounded-xl bg-muted/60 px-4 py-4"
      >
        <dl className="grid grid-cols-2 gap-3">
          <div className="flex flex-col gap-0.5">
            <dt className="text-sm text-muted-foreground">Pago até agora</dt>
            <dd className="text-base font-semibold tabular-nums">{formatBRL(quote.paid)}</dd>
          </div>
          <div className="flex flex-col gap-0.5">
            <dt className="text-sm text-muted-foreground">Reembolso</dt>
            <dd data-field="refund" className="text-base font-semibold tabular-nums">
              {formatBRL(refund)}
              {quote.paid > 0 ? (
                <span className="ml-1.5 text-sm font-normal text-muted-foreground">
                  ({quote.refund.pct}%)
                </span>
              ) : null}
            </dd>
          </div>
        </dl>
        <p className="flex items-start gap-2 text-sm leading-relaxed">
          <Info aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
          <span>{refundLine(quote, byHotel)}</span>
        </p>
      </section>

      {refund > 0 && canApprove ? (
        <SelectField
          label="Forma do estorno"
          name="refundMethod"
          value={method}
          onChange={(event) => setSelectedMethod(event.currentTarget.value as PaymentMethod)}
          options={options}
          description={
            method === 'PIX_MP'
              ? 'Acompanhe o estorno pelo Mercado Pago na ficha.'
              : 'O estorno fica registrado na ficha. Faça a devolução ao hóspede.'
          }
          error={fieldErrors.refundMethod}
        />
      ) : null}
      {refund > 0 && !canApprove ? (
        <p
          role="note"
          className="flex items-start gap-2 rounded-lg border border-border px-3.5 py-3 text-sm leading-relaxed"
        >
          <HandCoins aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          <span>
            O reembolso de <strong className="tabular-nums">{formatBRL(refund)}</strong> vai para a
            aprovação do gerente ou do dono. Os quartos são liberados agora; o dinheiro só sai
            depois da aprovação.
          </span>
        </p>
      ) : null}

      <TextareaField
        label="Motivo (opcional)"
        name="reason"
        maxLength={500}
        error={fieldErrors.reason}
      />
      <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" onClick={onDone}>
          Manter reserva
        </Button>
        <SubmitButton pending={pending} pendingLabel="Cancelando..." variant="destructive">
          {refund > 0 && canApprove
            ? `Cancelar e estornar ${formatBRL(refund)}`
            : 'Confirmar cancelamento'}
        </SubmitButton>
      </div>
    </form>
  );
}
