import { ChevronLeft } from 'lucide-react';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';

import { redirectIfTermsPending } from '@/app/(app)/[tenantSlug]/_lib/terms-gate';
import { Button } from '@/components/ui/button';
import { formatBRL } from '@/lib/money';
import { formatPhone } from '@/lib/phone';
import { getReservationFolio } from '@/modules/reservations/folio';
import { guardPage } from '@/server/auth/page-guard';
import { requireMembership } from '@/server/auth/session';
import { withTenant } from '@/server/db/tenant';
import { getTenantContext, hotelDisplayName } from '@/server/tenant-context';

import { STATUS, nothingOwed } from '../../../mapa/labels';
import { dateTimeIn, fullDate, PAYMENT_KINDS, PAYMENT_METHODS } from '../../_lib/labels';
import { PrintButton } from '../dados/imprimir/print-button';

export const metadata: Metadata = { title: 'Recibo da estadia' };

export default async function ReceiptPage({
  params,
}: PageProps<'/[tenantSlug]/reservas/[code]/recibo'>) {
  const { tenantSlug, code } = await params;
  const ctx = await getTenantContext(tenantSlug);
  await redirectIfTermsPending(ctx);
  const requestHeaders = await headers();
  const back = `/${tenantSlug}/reservas/${code}`;
  const { folio, settings } = await guardPage(back, async () => {
    const { tenantId } = await requireMembership(requestHeaders, tenantSlug, 'reservations.write', {
      allowWhenSuspended: true,
    });
    const folio = await getReservationFolio(requestHeaders, tenantSlug, code);
    const settings = await withTenant(tenantId, (tx) =>
      tx.tenantSettings.findUnique({
        where: { tenantId },
        select: { addressLine: true, whatsappContact: true },
      }),
    );
    return { folio, settings };
  });
  const { total, extras, paid, balance } = folio.balance;
  const items = folio.items.filter((item) => !item.voided);
  const payments = folio.payments.filter((payment) => payment.status === 'APPROVED');

  return (
    <div className="flex flex-col gap-8">
      <style>{`@media print {
        body * { visibility: hidden; }
        #folha-recibo, #folha-recibo * { visibility: visible; }
        #folha-recibo { position: absolute; inset: 0 auto auto 0; width: 100%; color: black; background: white; }
      }`}</style>
      <div className="flex flex-wrap items-center gap-3 print:hidden">
        <Button asChild variant="ghost" className="-ml-3 px-3">
          <Link href={`/${tenantSlug}/reservas/${folio.code}`}>
            <ChevronLeft aria-hidden="true" /> Voltar à reserva
          </Link>
        </Button>
        <PrintButton />
      </div>

      <article id="folha-recibo" className="flex flex-col gap-6">
        <header className="flex flex-col gap-1">
          <p className="text-xl font-semibold">{hotelDisplayName(ctx)}</p>
          {settings?.addressLine ? <p>{settings.addressLine}</p> : null}
          {settings?.whatsappContact ? (
            <p>WhatsApp {formatPhone(settings.whatsappContact)}</p>
          ) : null}
          <h1 className="mt-4 text-3xl font-semibold tracking-tight">Recibo da estadia</h1>
          <p>
            Reserva {folio.code} · {STATUS[folio.status].label}
          </p>
          <p>Hóspede: {folio.guest.name}</p>
        </header>
        <section
          aria-labelledby="diarias"
          className="flex flex-col gap-4 border-t border-border pt-4"
        >
          <h2 id="diarias" className="text-xl font-semibold">
            Quartos e diárias
          </h2>
          {folio.stays.map((stay) => (
            <div key={stay.id} className="flex flex-col gap-2">
              <h3 className="font-semibold">
                Quarto {stay.roomName} · {stay.roomTypeName}
              </h3>
              <p className="text-sm">
                Entrada {fullDate(stay.checkIn)} · Saída {fullDate(stay.checkOut)}
              </p>
              {stay.nights.length ? (
                <ul className="divide-y divide-border">
                  {stay.nights.map((night) => (
                    <li
                      key={night.date}
                      className="flex justify-between gap-3 py-1 text-sm break-inside-avoid"
                    >
                      <span>{fullDate(night.date)}</span>
                      <span className="tabular-nums">{formatBRL(night.total)}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-sm">Detalhamento das diárias indisponível.</p>
              )}
              <p className="text-right font-medium">Total do quarto {formatBRL(stay.total)}</p>
            </div>
          ))}
        </section>
        <section
          aria-labelledby="consumos"
          className="flex flex-col gap-2 border-t border-border pt-4"
        >
          <h2 id="consumos" className="text-xl font-semibold">
            Consumos
          </h2>
          {items.length === 0 ? (
            <p>Nenhum consumo lançado.</p>
          ) : (
            <ul className="divide-y divide-border">
              {items.map((item) => (
                <li
                  key={item.id}
                  className="flex justify-between gap-3 py-2 text-sm break-inside-avoid"
                >
                  <span>
                    {item.quantity} × {item.description} ({formatBRL(item.unitPrice)} cada)
                  </span>
                  <span className="shrink-0 tabular-nums">{formatBRL(item.amount)}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
        <section
          aria-labelledby="pagamentos-recibo"
          className="flex flex-col gap-2 border-t border-border pt-4"
        >
          <h2 id="pagamentos-recibo" className="text-xl font-semibold">
            Pagamentos confirmados
          </h2>
          {payments.length === 0 ? (
            <p>Nenhum pagamento confirmado.</p>
          ) : (
            <ul className="divide-y divide-border">
              {payments.map((payment) => (
                <li
                  key={payment.id}
                  className="flex justify-between gap-3 py-2 text-sm break-inside-avoid"
                >
                  <span>
                    {PAYMENT_KINDS[payment.kind]} · {PAYMENT_METHODS[payment.method]} ·{' '}
                    {dateTimeIn(payment.approvedAt ?? payment.createdAt, folio.timezone)}
                  </span>
                  <span className="shrink-0 tabular-nums">
                    {formatBRL(payment.kind === 'REFUND' ? -payment.amount : payment.amount)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
        <dl className="flex flex-col gap-2 border-t border-border pt-4 break-inside-avoid">
          {[
            ['Diárias', formatBRL(total)],
            ['Consumos', formatBRL(extras)],
            ['Total', formatBRL(total + extras)],
            ['Pago (líquido)', formatBRL(paid)],
            [
              'Saldo final',
              nothingOwed(folio.status)
                ? 'Sem saldo a receber'
                : balance > 0
                  ? `Pendente · ${formatBRL(balance)}`
                  : balance < 0
                    ? `Crédito · ${formatBRL(-balance)}`
                    : 'Pago',
            ],
          ].map(([label, value]) => (
            <div key={label} className="flex justify-between gap-3">
              <dt className="font-medium">{label}</dt>
              <dd className="font-semibold tabular-nums">{value}</dd>
            </div>
          ))}
        </dl>
      </article>
    </div>
  );
}
