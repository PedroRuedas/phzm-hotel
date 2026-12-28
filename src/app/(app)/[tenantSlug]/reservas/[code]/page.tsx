import { ChevronLeft, Hourglass, Mail, MessageCircle, TriangleAlert } from 'lucide-react';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';
import { forbidden, notFound } from 'next/navigation';

import { getHotelFloorPlan } from '@/brands/floor-plan-registry';
import { isLuxuryRoomType } from '@/components/room-3d/room-variant';
import { Button } from '@/components/ui/button';
import { diffDays } from '@/lib/dates';
import { formatBRL } from '@/lib/money';
import { formatPhone } from '@/lib/phone';
import { loadDeskDocuments } from '@/modules/documents/documents';
import { reservationFnrh } from '@/modules/fnrh/view';
import { getFicha } from '@/modules/guests/ficha';
import { countryOptions } from '@/modules/guests/fnrh-domains';
import { relatedGuests } from '@/modules/guests/lgpd';
import { manualMessageChannels } from '@/modules/messages/manual';
import { reservationMessages } from '@/modules/messages/view';
import { getReservationFolio, type ReservationFolio } from '@/modules/reservations/folio';
import { refundMethodFor } from '@/modules/reservations/payment-methods';
import { previewCancellation } from '@/modules/reservations/refunds';
import { NotFoundError } from '@/server/auth/errors';
import { can } from '@/server/auth/permissions';
import { getTenantContext, hotelDisplayName } from '@/server/tenant-context';

import { StatusBadge } from '../../mapa/bar-details';
import { CHANNEL, nothingOwed, owedFor, shortDate } from '../../mapa/labels';
import { dateTimeIn, refundMethodOptions } from '../_lib/labels';
import { FNRH_CHECKIN_WARNING } from '../_lib/messages';
import { describePolicy } from '../_lib/policy-text';
import { ChargesSection } from './charges-section';
import { FnrhCard } from './fnrh-card';
import { FolioActions } from './folio-actions';
import { GuestDataMenu } from './guest-data-menu';
import { GuestsSection } from './guests-section';
import { MessagesCard } from './messages-card';
import { PaymentLinkCard } from './payment-link-card';
import { PrecheckinCard } from './precheckin-card';
import { creditRefundCeiling, pendingRefundsOf } from '@/modules/reservations/refunds';

import { PaymentsSection } from './payments-section';
import { RefundRequests } from './refund-requests';
import { ReservationRoom3D } from './reservation-room-3d';
import { StaysSection } from './stays-section';

/** Instante já passou, na hora desta renderização (o link do pré-check-in venceu). */
function isPast(instant: Date): boolean {
  return instant.getTime() <= Date.now();
}

async function loadFolio(tenantSlug: string, code: string): Promise<ReservationFolio> {
  try {
    return await getReservationFolio(await headers(), tenantSlug, code);
  } catch (error) {
    // Código inexistente ou de outro hotel: 404, sem dizer se existe em outro lugar.
    if (error instanceof NotFoundError) notFound();
    throw error;
  }
}

export async function generateMetadata({
  params,
}: PageProps<'/[tenantSlug]/reservas/[code]'>): Promise<Metadata> {
  const { tenantSlug, code } = await params;
  const ctx = await getTenantContext(tenantSlug);
  return { title: `Reserva ${code.toUpperCase()} · ${hotelDisplayName(ctx)}` };
}

export default async function ReservationFolioPage({
  params,
}: PageProps<'/[tenantSlug]/reservas/[code]'>) {
  const { tenantSlug, code } = await params;
  const ctx = await getTenantContext(tenantSlug);
  if (!can(ctx.role, 'frontdesk.operate')) forbidden();
  const folio = await loadFolio(tenantSlug, code);
  const ficha = await getFicha(await headers(), tenantSlug, code);
  // O principal decide o que a LGPD mostra (os acompanhantes, na lista). O aviso do check-in
  // olha todos os hóspedes a enviar: um sem ficha pronta deixa o envio ao governo parado.
  const primary = ficha.guests.find((g) => g.isPrimary);
  const fnrhBlocked = ficha.guests.some((g) => !g.fnrhExcluded && !g.fnrhReady);
  const primaryAnonymized = primary?.anonymized ?? false;
  const canWrite = can(ctx.role, 'reservations.write');
  const canViewDocuments = can(ctx.role, 'guests.view_documents');
  // Fotos de documento: só metadados aqui (a imagem carrega em "Ver", com auditoria).
  const documents = canViewDocuments
    ? await loadDeskDocuments(await headers(), tenantSlug, ficha.reservationId).then(
        ({ configured, byGuest }) => ({
          code: folio.code,
          configured,
          byGuest: Object.fromEntries(
            [...byGuest].map(([guestId, list]) => [
              guestId,
              list.map((doc) => ({
                id: doc.id,
                kind: doc.kind,
                mime: doc.mime,
                createdLabel: dateTimeIn(doc.createdAt, folio.timezone),
                uploadedBy: doc.uploadedBy,
              })),
            ]),
          ),
        }),
      )
    : null;
  // "Enviar ao hóspede" (pré-check-in e link de pagamento): só com WhatsApp autorizado ou e-mail.
  const sendChannels = primaryAnonymized
    ? []
    : await manualMessageChannels(await headers(), tenantSlug, folio.id);
  // Cartão "Mensagens": os avisos ao hóspede e a autorização do WhatsApp do principal.
  const messages = await reservationMessages(await headers(), tenantSlug, folio.id);
  // Cartão "Ficha no governo (FNRH)": o status de cada hóspede no envio ao governo.
  const fnrh = await reservationFnrh(await headers(), tenantSlug, folio.id);
  const canApprove = can(ctx.role, 'refunds.approve');
  // LGPD (Dono e Gerente): outras reservas possivelmente da mesma pessoa.
  const related = can(ctx.role, 'guests.export_delete')
    ? await relatedGuests(await headers(), tenantSlug, folio.id)
    : null;
  const methodsFor = (amount: number) => ({
    defaultMethod: refundMethodFor(folio.payments, amount, folio.mpRefundable),
    options: refundMethodOptions(amount, folio.mpRefundable),
  });
  // As duas prévias (pelo hóspede e pelo hotel) no dia de hoje do hotel; o serviço recalcula.
  const cancel =
    canWrite && folio.canCancel
      ? await (async () => {
          const h = await headers();
          const [guest, hotel] = await Promise.all([
            previewCancellation(h, tenantSlug, { reservationId: folio.id, byHotel: false }),
            previewCancellation(h, tenantSlug, { reservationId: folio.id, byHotel: true }),
          ]);
          return {
            quotes: {
              guest: { ...guest, methods: methodsFor(guest.refund.amount) },
              hotel: { ...hotel, methods: methodsFor(hotel.refund.amount) },
            },
            canApprove,
          };
        })()
      : null;
  const channel = CHANNEL[folio.channel];
  const ChannelIcon = channel.icon;
  const floorPlan = getHotelFloorPlan(ctx.tenant.brandKey ?? tenantSlug);
  const rooms = folio.stays.map(({ id, roomName, roomTypeName }) => ({
    id,
    roomName,
    roomTypeName,
    premium: isLuxuryRoomType(roomTypeName, floorPlan),
  }));
  const first = folio.stays[0];
  const summary = first
    ? `Reserva ${folio.code} de ${folio.guest.name}, ${shortDate(first.checkIn)} a ${shortDate(first.checkOut)}`
    : `Reserva ${folio.code} de ${folio.guest.name}`;
  const { total, extras, paid, balance } = folio.balance;

  return (
    <div className="flex flex-col gap-10">
      <header className="flex flex-col gap-4">
        <Button asChild variant="ghost" className="-ml-3 w-fit px-3">
          <Link href={`/${tenantSlug}/reservas`}>
            <ChevronLeft aria-hidden="true" />
            Reservas
          </Link>
        </Button>
        <div className="flex flex-col gap-2">
          <h1 className="text-4xl font-semibold tracking-tight sm:text-5xl">
            Reserva <span className="tabular-nums">{folio.code}</span>
          </h1>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-base">
            <span className="font-medium">{folio.guest.name}</span>
            <StatusBadge status={folio.status} />
            <span className="inline-flex items-center gap-1.5 text-muted-foreground">
              <ChannelIcon aria-hidden="true" className="size-4" strokeWidth={1.75} />
              {channel.label}
            </span>
          </div>
        </div>
      </header>

      <div
        className={
          rooms.length ? 'grid gap-8 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]' : undefined
        }
      >
        <div className="flex min-w-0 flex-col gap-10">
          <section
            aria-labelledby="resumo"
            className="flex flex-col gap-5 rounded-2xl bg-card px-5 py-5 sm:px-6"
          >
            <h2 id="resumo" className="sr-only">
              Resumo financeiro
            </h2>
            <dl className="grid grid-cols-3 gap-4">
              <div className="flex flex-col gap-1">
                <dt className="text-sm text-muted-foreground">Total</dt>
                <dd className="text-lg font-semibold tabular-nums sm:text-xl">
                  {formatBRL(total + extras)}
                  {extras > 0 ? (
                    <span className="block text-sm font-normal text-muted-foreground">
                      com {formatBRL(extras)} em consumos
                    </span>
                  ) : null}
                </dd>
              </div>
              <div className="flex flex-col gap-1">
                <dt className="text-sm text-muted-foreground">Pago</dt>
                <dd className="text-lg font-semibold tabular-nums sm:text-xl">{formatBRL(paid)}</dd>
              </div>
              <div className="flex flex-col gap-1">
                <dt className="text-sm text-muted-foreground">Saldo</dt>
                <dd data-field="balance" className="text-lg font-semibold tabular-nums sm:text-xl">
                  {nothingOwed(folio.status) ? (
                    <span className="text-base font-medium text-muted-foreground">
                      Sem saldo a receber
                    </span>
                  ) : (
                    formatBRL(owedFor(folio.status, balance))
                  )}
                </dd>
              </div>
            </dl>
            {folio.status === 'PENDING' ? (
              <p
                role="status"
                className="flex items-start gap-2 rounded-lg border border-warning bg-warning-soft px-3.5 py-3 text-sm"
              >
                <Hourglass aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
                <span>
                  Aguardando o sinal de{' '}
                  <strong className="tabular-nums">{formatBRL(folio.depositAmount)}</strong>
                  {folio.holdExpiresAt ? (
                    <>
                      . O quarto fica segurado até{' '}
                      <strong className="tabular-nums">
                        {dateTimeIn(folio.holdExpiresAt, folio.timezone)}
                      </strong>
                    </>
                  ) : null}
                  .
                </span>
              </p>
            ) : null}
            {folio.pending ? (
              <p
                role="status"
                className="flex items-start gap-2 rounded-lg border border-warning bg-warning-soft px-3.5 py-3 text-sm"
              >
                <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
                <span>
                  Saiu com pendência de{' '}
                  <strong className="tabular-nums">{formatBRL(folio.pending.amount)}</strong>
                  {folio.pending.reason ? `: ${folio.pending.reason}` : ''}. O pagamento que zerar o
                  saldo encerra a pendência.
                </span>
              </p>
            ) : null}
            {balance < 0 ? (
              <p
                role="status"
                className="flex items-start gap-2 rounded-lg border border-warning bg-warning-soft px-3.5 py-3 text-sm"
              >
                <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
                <span>
                  O hóspede tem <strong className="tabular-nums">{formatBRL(-balance)}</strong> de
                  crédito: foi pago mais que o total. Devolva ou use em consumo.
                </span>
              </p>
            ) : null}
            {canWrite ? (
              <FolioActions
                tenantSlug={tenantSlug}
                reservationId={folio.id}
                balance={balance}
                summary={summary}
                canPay={folio.canPay}
                cancel={cancel}
                deposit={
                  folio.canConfirmDeposit
                    ? { amount: folio.depositAmount, expired: folio.status === 'EXPIRED' }
                    : null
                }
                lifecycle={{ ...folio.lifecycle, paid: Math.max(paid, 0), fnrhBlocked }}
              />
            ) : null}
            {folio.canCreatePaymentLink ? (
              <PaymentLinkCard
                key={folio.id}
                tenantSlug={tenantSlug}
                reservationId={folio.id}
                initialLink={folio.paymentLink}
                sendChannels={sendChannels}
              />
            ) : null}
            {canWrite && folio.lifecycle.canCheckIn && fnrhBlocked ? (
              <p data-field="ficha-warning" className="text-sm text-muted-foreground">
                {FNRH_CHECKIN_WARNING}. O check-in não depende disso: complete a ficha em Hóspedes
                da reserva quando puder.
              </p>
            ) : null}
            {canWrite && folio.lifecycle.checkInHint ? (
              <p className="text-sm text-muted-foreground">{folio.lifecycle.checkInHint}</p>
            ) : null}
            <RefundRequests
              tenantSlug={tenantSlug}
              requests={folio.refundRequests}
              timezone={folio.timezone}
              canApprove={canApprove}
              methods={methodsFor(
                folio.refundRequests.find((r) => r.status === 'PENDING')?.amount ?? 0,
              )}
            />
            {folio.status === 'EXPIRED' ? (
              <p className="text-sm text-muted-foreground">
                Reserva expirada: o prazo do sinal venceu e o quarto foi liberado. Se o sinal chegou
                depois, confirme o recebimento: ela volta se o quarto ainda estiver livre.
              </p>
            ) : folio.status === 'NO_SHOW' ? (
              <p className="text-sm text-muted-foreground">
                Hóspede não compareceu: os quartos foram liberados e o que foi pago ficou retido.
              </p>
            ) : !folio.canPay && !folio.canCancel ? (
              <p className="text-sm text-muted-foreground">
                Reserva cancelada: não aceita pagamentos nem mudanças.
              </p>
            ) : null}
          </section>

          <StaysSection stays={folio.stays} />
          <ChargesSection
            tenantSlug={tenantSlug}
            reservationId={folio.id}
            stays={folio.stays.map((s) => ({
              id: s.id,
              roomName: s.roomName,
              nights: diffDays(s.checkIn, s.checkOut),
              total: s.total,
            }))}
            items={folio.items}
            balance={folio.balance}
            status={folio.status}
            timezone={folio.timezone}
            suggestions={folio.chargeSuggestions}
            canCharge={folio.canCharge}
            canVoid={canWrite}
          />
          <PaymentsSection
            tenantSlug={tenantSlug}
            payments={folio.payments}
            timezone={folio.timezone}
            canApprove={canApprove}
            reservationId={folio.id}
            creditCeiling={
              folio.status === 'CHECKED_IN' || folio.status === 'CHECKED_OUT'
                ? creditRefundCeiling(folio.balance, pendingRefundsOf(folio.payments))
                : 0
            }
          />
        </div>
        <aside className="flex flex-col gap-10">
          <section aria-labelledby="hospede" className="flex flex-col gap-3">
            <h2 id="hospede" className="text-xl font-semibold tracking-tight">
              Hóspede
            </h2>
            <p className="text-base font-medium">{folio.guest.name}</p>
            <ul className="flex flex-col gap-1">
              {folio.guest.phone ? (
                <li>
                  <a
                    href={`https://wa.me/${folio.guest.phone.slice(1)}`}
                    rel="noopener noreferrer"
                    className="inline-flex min-h-11 items-center gap-2 text-primary underline-offset-4 hover:underline"
                  >
                    <MessageCircle aria-hidden="true" className="size-4" strokeWidth={1.75} />
                    <span className="tabular-nums">{formatPhone(folio.guest.phone)}</span>
                    <span className="sr-only">(abrir no WhatsApp)</span>
                  </a>
                </li>
              ) : null}
              {folio.guest.email ? (
                <li>
                  <a
                    href={`mailto:${folio.guest.email}`}
                    className="inline-flex min-h-11 items-center gap-2 break-all text-primary underline-offset-4 hover:underline"
                  >
                    <Mail aria-hidden="true" className="size-4 shrink-0" strokeWidth={1.75} />
                    {folio.guest.email}
                  </a>
                </li>
              ) : null}
              {!folio.guest.phone && !folio.guest.email ? (
                <li className="text-sm text-muted-foreground">Sem WhatsApp nem e-mail.</li>
              ) : null}
            </ul>
            <GuestsSection
              context={{
                tenantSlug,
                reservationId: ficha.reservationId,
                checkIn: ficha.checkIn,
                domains: ficha.domains,
                countries: countryOptions(),
              }}
              guests={ficha.guests}
              capacity={ficha.capacity}
              canViewDocuments={canViewDocuments}
              documents={documents}
            />
            {primaryAnonymized ? null : (
              <PrecheckinCard
                tenantSlug={tenantSlug}
                reservationId={ficha.reservationId}
                sendChannels={sendChannels}
                submittedLabel={
                  ficha.precheckin?.submittedAt
                    ? dateTimeIn(ficha.precheckin.submittedAt, folio.timezone)
                    : null
                }
                // O link vence no início do dia seguinte: mostra o último minuto em que vale.
                expiresLabel={
                  ficha.precheckin && !ficha.precheckin.submittedAt
                    ? dateTimeIn(
                        new Date(ficha.precheckin.expiresAt.getTime() - 60_000),
                        folio.timezone,
                      )
                    : null
                }
                expired={
                  ficha.precheckin !== null &&
                  !ficha.precheckin.submittedAt &&
                  isPast(ficha.precheckin.expiresAt)
                }
              />
            )}
            {related ? (
              <GuestDataMenu
                tenantSlug={tenantSlug}
                code={folio.code}
                reservationId={folio.id}
                guestName={folio.guest.name}
                status={folio.status}
                anonymized={primaryAnonymized}
                related={related}
              />
            ) : null}
          </section>
          {fnrh.available || fnrh.hasSubmissions ? (
            <FnrhCard
              tenantSlug={tenantSlug}
              reservationId={folio.id}
              view={fnrh}
              timezone={folio.timezone}
            />
          ) : null}
          <MessagesCard messages={messages} timezone={folio.timezone} />
          <section aria-labelledby="politica" className="flex flex-col gap-3">
            <h2 id="politica" className="text-xl font-semibold tracking-tight">
              Política de cancelamento
            </h2>
            <p className="text-sm leading-relaxed text-muted-foreground">
              {folio.policy
                ? describePolicy(folio.policy)
                : 'Política não registrada nesta reserva.'}{' '}
              Vale a política acordada na reserva, mesmo que a tarifa mude depois.
            </p>
          </section>
          {folio.notes ? (
            <section aria-labelledby="observacoes" className="flex flex-col gap-3">
              <h2 id="observacoes" className="text-xl font-semibold tracking-tight">
                Observações
              </h2>
              <p className="text-sm leading-relaxed whitespace-pre-line">{folio.notes}</p>
            </section>
          ) : null}
        </aside>
        <ReservationRoom3D rooms={rooms} />
      </div>
    </div>
  );
}
