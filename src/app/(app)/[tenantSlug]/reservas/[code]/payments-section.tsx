import { formatBRL } from '@/lib/money';
import type { FolioPayment } from '@/modules/reservations/folio';

import { PAYMENT_KINDS, PAYMENT_METHODS, PAYMENT_STATUS, dateTimeIn } from '../_lib/labels';

/** Pagamentos da reserva, do mais antigo ao mais novo. Estorno aparece com sinal negativo. */
export function PaymentsSection({
  payments,
  timezone,
}: {
  payments: readonly FolioPayment[];
  timezone: string;
}) {
  return (
    <section aria-labelledby="pagamentos" className="flex flex-col gap-4">
      <h2 id="pagamentos" className="text-xl font-semibold tracking-tight sm:text-2xl">
        Pagamentos
      </h2>
      {payments.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          Nenhum pagamento ainda. O que for registrado aqui entra no saldo na hora.
        </p>
      ) : (
        <ul className="flex flex-col divide-y divide-border">
          {payments.map((p) => {
            const signed = p.kind === 'REFUND' ? -p.amount : p.amount;
            const counts = p.status === 'APPROVED';
            return (
              <li key={p.id} className="flex items-start justify-between gap-4 py-3">
                <div className="flex min-w-0 flex-col gap-0.5">
                  <p className="text-sm font-medium">
                    {PAYMENT_METHODS[p.method]}, {PAYMENT_KINDS[p.kind].toLowerCase()}
                  </p>
                  <p className="text-sm text-muted-foreground tabular-nums">
                    {dateTimeIn(p.createdAt, timezone)}
                    {counts ? '' : `, ${PAYMENT_STATUS[p.status].toLowerCase()} (fora do saldo)`}
                  </p>
                </div>
                <p
                  className={`shrink-0 text-sm font-semibold tabular-nums ${counts ? '' : 'text-muted-foreground line-through'}`}
                >
                  {formatBRL(signed)}
                </p>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
