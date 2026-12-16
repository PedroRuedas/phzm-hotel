import { formatBRL } from '@/lib/money';
import type { FolioPayment } from '@/modules/reservations/folio';

import { PAYMENT_KINDS, PAYMENT_METHODS, PAYMENT_STATUS, dateTimeIn } from '../_lib/labels';
import { CreditRefundForm, FailedRefundForms, OrphanRefundForm } from './mp-refund-forms';

const REFUND_STATUS = {
  PENDING: 'Estorno em processamento',
  APPROVED: 'Estornado',
  REJECTED: 'Falhou',
  EXPIRED: 'Falhou',
  REFUNDED: 'Estornado',
} satisfies typeof PAYMENT_STATUS;

/** Pagamentos da reserva, do mais antigo ao mais novo. Estorno aparece com sinal negativo. */
export function PaymentsSection({
  tenantSlug,
  payments,
  timezone,
  canApprove,
  reservationId,
  creditCeiling,
}: {
  tenantSlug: string;
  payments: readonly FolioPayment[];
  canApprove: boolean;
  timezone: string;
  reservationId: string;
  /** Crédito devolvível agora (centavos); 0 quando não cabe devolver. */
  creditCeiling: number;
}) {
  return (
    <section aria-labelledby="pagamentos" className="flex flex-col gap-4">
      <h2 id="pagamentos" className="text-xl font-semibold tracking-tight sm:text-2xl">
        Pagamentos
      </h2>
      {canApprove && creditCeiling > 0 ? (
        <div className="flex flex-col gap-3 rounded-lg border border-warning bg-warning-soft p-4">
          <p className="text-sm">
            <strong>Hóspede tem {formatBRL(creditCeiling)} a receber de volta.</strong> Devolva o
            valor ou use em consumo.
          </p>
          <CreditRefundForm
            tenantSlug={tenantSlug}
            reservationId={reservationId}
            ceiling={creditCeiling}
          />
        </div>
      ) : null}
      {payments
        .filter((p) => p.orphanRefundable > 0)
        .map((p) => (
          <div
            key={p.id}
            className="flex flex-col gap-3 rounded-lg border border-warning bg-warning-soft p-4"
          >
            <p className="text-sm">
              <strong>Pix sem quarto.</strong> {formatBRL(p.orphanRefundable)} disponíveis para
              estorno.
            </p>
            {canApprove && p.canRefundOrphan ? (
              <OrphanRefundForm
                tenantSlug={tenantSlug}
                paymentId={p.id}
                amount={p.orphanRefundable}
              />
            ) : null}
          </div>
        ))}
      {payments.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          Nenhum pagamento ainda. O que for registrado aqui entra no saldo na hora.
        </p>
      ) : (
        <ul className="flex flex-col divide-y divide-border">
          {payments.map((p) => {
            const isRefund = p.kind === 'REFUND';
            const signed = isRefund ? -p.amount : p.amount;
            const counts = p.status === 'APPROVED';
            return (
              <li key={p.id} className="flex flex-col gap-3 py-3">
                <div className="flex items-start justify-between gap-4">
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <p className="text-sm font-medium">
                      {PAYMENT_METHODS[p.method]}, {PAYMENT_KINDS[p.kind].toLowerCase()}
                    </p>
                    <p className="text-sm text-muted-foreground tabular-nums">
                      {dateTimeIn(p.createdAt, timezone)}
                      {!isRefund && !counts
                        ? `, ${PAYMENT_STATUS[p.status].toLowerCase()} (fora do saldo)`
                        : null}
                    </p>
                    {isRefund ? (
                      <p className="text-sm font-medium">
                        {REFUND_STATUS[p.status]}
                        {counts ? null : ' (fora do saldo)'}
                      </p>
                    ) : null}
                    {isRefund && p.lastError ? (
                      <p className="text-sm text-muted-foreground">{p.lastError}</p>
                    ) : null}
                  </div>
                  <p
                    className={`shrink-0 text-sm font-semibold tabular-nums ${counts ? '' : 'text-muted-foreground line-through'}`}
                  >
                    {formatBRL(signed)}
                  </p>
                </div>
                {canApprove && p.canResolveRefund ? (
                  <FailedRefundForms
                    tenantSlug={tenantSlug}
                    refundId={p.id}
                    canRetry={p.canRetryRefund}
                  />
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
