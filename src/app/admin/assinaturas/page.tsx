import { randomUUID } from 'node:crypto';

import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';

import type { CardSubscriptionStatus, TenantStatus } from '@/generated/prisma/enums';
import { centsToInput, formatBRL } from '@/lib/money';
import { chargeAmount, PLANS } from '@/modules/billing/plans';
import { listSubscriptionsOverview } from '@/modules/billing/platform-admin';
import { NotFoundError } from '@/server/auth/errors';

import { CancelCardForm, ExtendTrialForm, FounderForm, ManualPaymentForm } from './admin-forms';

export const metadata: Metadata = {
  title: 'Assinaturas · Administração',
  robots: { index: false, follow: false },
};

const STATUS_LABEL: Record<TenantStatus, string> = {
  TRIAL: 'Em teste',
  ACTIVE: 'Em dia',
  PAST_DUE: 'Atrasado',
  RESTRICTED: 'Restrito',
  SUSPENDED: 'Suspenso',
};

const CARD_LABEL: Record<CardSubscriptionStatus, string> = {
  PENDING: 'Aguardando o Dono concluir no MP',
  AUTHORIZED: 'Ativo',
  PAUSED: 'Pausado no MP',
  CANCELLED: 'Cancelado',
};

/** Status do cartão em palavras e o valor; o pendente quando o MP ainda não tem o valor novo. */
function cardText(row: {
  cardStatus: CardSubscriptionStatus | null;
  cardAmount: number | null;
  cardAmountPending: number | null;
}): string {
  if (row.cardStatus === null) return 'Sem cartão';
  const amount = row.cardAmount === null ? '' : ` · ${formatBRL(row.cardAmount)}`;
  const pending =
    row.cardAmountPending === null
      ? ''
      : ` · valor pendente no MP: ${formatBRL(row.cardAmountPending)}`;
  return `${CARD_LABEL[row.cardStatus]}${amount}${pending}`;
}

const ALERT_LABEL: Record<string, string> = {
  'subscription.late_payment': 'Pix pago após o encerramento',
  'subscription.amount_mismatch': 'Divergência de valor',
  'subscription.reference_mismatch': 'Divergência de referência',
};

function day(date: Date | null, timezone: string): string {
  return date
    ? new Intl.DateTimeFormat('pt-BR', {
        timeZone: timezone,
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
      }).format(date)
    : '—';
}

/**
 * Administração da plataforma: hotéis, status, datas, cobrança pendente e cartão, com as ações
 * (pagamento manual, extensão do teste, fundador e cancelamento do cartão).
 * Fora de `PLATFORM_ADMIN_USER_IDS` (ou sem sessão) responde 404, igual a uma rota inexistente.
 * Layout próprio, fora do painel do hotel.
 */
export default async function AdminSubscriptionsPage() {
  const requestHeaders = await headers();
  let rows;
  try {
    rows = await listSubscriptionsOverview(requestHeaders);
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    throw error;
  }

  return (
    <main className="mx-auto flex w-full max-w-5xl flex-col gap-8 px-4 py-8 sm:px-8">
      <header className="flex flex-col gap-1.5">
        <p className="text-sm font-medium text-muted-foreground">Phzm Hotel · Administração</p>
        <h1 className="font-heading text-4xl font-semibold tracking-tight">Assinaturas</h1>
        <p className="text-base text-muted-foreground">
          {rows.length === 1 ? '1 hotel' : `${rows.length} hotéis`}. Datas no fuso de cada hotel.
        </p>
      </header>

      {rows.length === 0 ? (
        <p className="text-base text-muted-foreground">Nenhum hotel cadastrado ainda.</p>
      ) : (
        <ul className="flex flex-col gap-6">
          {rows.map((row) => (
            <li key={row.tenantId}>
              <article
                aria-labelledby={`hotel-${row.tenantId}`}
                className="flex flex-col gap-5 rounded-xl border bg-card p-5"
              >
                <div className="flex flex-col gap-1">
                  <h2 id={`hotel-${row.tenantId}`} className="text-xl font-semibold break-words">
                    {row.name}
                  </h2>
                  <p className="text-sm break-all text-muted-foreground">
                    /{row.slug} · {row.timezone}
                  </p>
                </div>

                <dl className="grid grid-cols-1 gap-x-6 gap-y-3 text-sm sm:grid-cols-2 lg:grid-cols-4">
                  <div>
                    <dt className="text-muted-foreground">Status</dt>
                    <dd className="font-medium">{STATUS_LABEL[row.status]}</dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">Plano</dt>
                    <dd className="font-medium">
                      {PLANS[row.plan].label}
                      {row.founderDiscount ? ' · fundador (−50%)' : ''}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">Fim do teste</dt>
                    <dd className="font-medium">{day(row.trialEndsAt, row.timezone)}</dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">Fim do período pago</dt>
                    <dd className="font-medium">{day(row.currentPeriodEnd, row.timezone)}</dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">Quartos ativos</dt>
                    <dd className="font-medium">{row.activeRooms}</dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">Cobrança pendente</dt>
                    <dd className="font-medium">
                      {row.pendingAmount === null
                        ? 'Nenhuma'
                        : `${formatBRL(row.pendingAmount)} desde ${day(row.pendingCreatedAt, row.timezone)}`}
                    </dd>
                  </div>
                  <div className="sm:col-span-2">
                    <dt className="text-muted-foreground">Cartão</dt>
                    <dd className="font-medium break-words">{cardText(row)}</dd>
                  </div>
                </dl>

                {row.alertCount > 0 && (
                  <section className="rounded-lg border border-amber-500/50 bg-amber-500/10 p-3 text-sm">
                    <h3 className="font-semibold">Alertas de cobrança (últimos 30 dias)</h3>
                    <p>
                      {row.alertCount} {row.alertCount === 1 ? 'ocorrência' : 'ocorrências'}.
                      {row.lastAlertAction && (
                        <>
                          {' '}
                          Último alerta: {ALERT_LABEL[row.lastAlertAction]} em{' '}
                          {day(row.lastAlertAt, row.timezone)}.
                        </>
                      )}
                    </p>
                  </section>
                )}

                {row.cardStatus !== null ? (
                  <CancelCardForm
                    tenantId={row.tenantId}
                    hotelName={row.name}
                    active={row.cardStatus !== 'CANCELLED'}
                  />
                ) : null}

                <div className="grid gap-6 border-t pt-5 lg:grid-cols-2">
                  <ManualPaymentForm
                    tenantId={row.tenantId}
                    hotelName={row.name}
                    plan={row.plan}
                    initialIdempotencyKey={randomUUID()}
                    suggestedAmount={centsToInput(
                      chargeAmount(row.plan, 'MONTHLY', row.founderDiscount),
                    )}
                  />
                  <div className="flex flex-col gap-6">
                    <ExtendTrialForm tenantId={row.tenantId} hotelName={row.name} />
                    <FounderForm
                      tenantId={row.tenantId}
                      hotelName={row.name}
                      on={row.founderDiscount}
                    />
                  </div>
                </div>
              </article>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
