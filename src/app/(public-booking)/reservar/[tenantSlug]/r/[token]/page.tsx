import { CircleAlert, MessageCircle } from 'lucide-react';
import type { Metadata } from 'next';
import Image from 'next/image';
import { notFound } from 'next/navigation';
import { cache } from 'react';

import { describePolicy } from '@/app/(app)/[tenantSlug]/reservas/_lib/policy-text';
import { Button } from '@/components/ui/button';
import { formatBRL } from '@/lib/money';
import { cn } from '@/lib/utils';
import {
  getPublicReservationView,
  type PublicReservationView,
} from '@/modules/booking/public-reservation-view';

import {
  holdUntilLabel,
  nightsLabel,
  peopleLabel,
  stayDate,
  whatsappLink,
} from '../../_lib/format';
import { TONE_CLASS, reservationState } from '../../_lib/reservation-state';
import { PublicHeader } from '../../public-header';
import { PayerForm, RetryPixButton } from './mp-pix';
import { Countdown, CopyButton, StatusPoller } from './status-poller';

/** Memoizado por request: `generateMetadata` e a página leem a reserva uma vez. */
const loadView = cache(getPublicReservationView);

/** Hora do servidor nesta renderização: a contagem regressiva corrige o relógio do navegador. */
function renderedAt(): string {
  return new Date().toISOString();
}

const PIX_KEY_TYPES: Record<NonNullable<PublicReservationView['pix']>['keyType'], string> = {
  CPF: 'CPF',
  CNPJ: 'CNPJ',
  EMAIL: 'E-mail',
  PHONE: 'Telefone',
  RANDOM: 'Chave aleatória',
};

export async function generateMetadata({
  params,
}: PageProps<'/reservar/[tenantSlug]/r/[token]'>): Promise<Metadata> {
  const { tenantSlug, token } = await params;
  const view = await loadView(tenantSlug, token);
  // A página da reserva é do hóspede: fora dos buscadores sempre (o link é a credencial).
  const robots = { index: false, follow: false };
  if (!view) return { title: 'Página não encontrada', robots };
  const name = view.hotel.brand?.displayName ?? view.hotel.name;
  return { title: { absolute: `Reserva ${view.code} · ${name}` }, robots };
}

/**
 * Página da reserva do hóspede: código, resumo, sinal e a chave Pix do hotel com contagem
 * regressiva; depois, o estado da reserva (`reservationState`). Token alheio ou inexistente
 * → 404, igual (Review Focus 5).
 */
export default async function PublicReservationPage({
  params,
}: PageProps<'/reservar/[tenantSlug]/r/[token]'>) {
  const { tenantSlug, token } = await params;
  const view = await loadView(tenantSlug, token);
  if (!view) notFound();

  const state = reservationState(view.status);
  const { title, badge, tone, Icon } = state;
  const name = view.hotel.brand?.displayName ?? view.hotel.name;
  const pending = view.status === 'PENDING';
  const { pixState, mpPix } = view;
  const qr = pending && pixState === 'READY' && mpPix ? mpPix : null;
  // Chave manual: no hotel sem MP, ou como alternativa quando o MP falhou. Com QR na tela
  // (ou pedindo o CPF), não: o hóspede não paga duas vezes.
  const manual =
    pending && !qr && pixState !== 'NEEDS_PAYER' && pixState !== 'IN_REVIEW' ? view.pix : null;
  const payable = Boolean(qr || manual || (pending && pixState));
  const lead = qr
    ? 'Seus quartos estão separados. Pague o sinal com o Pix abaixo: assim que o pagamento cair, a reserva se confirma sozinha nesta página.'
    : state.lead;
  const whatsapp = view.hotel.whatsappContact;
  const unavailable = pending && pixState === 'UNAVAILABLE';
  const inReview = pending && pixState === 'IN_REVIEW';
  const message = unavailable
    ? `Olá! Fiz a reserva ${view.code} pelo site e não consegui gerar o Pix do sinal de ${formatBRL(view.depositAmount)}. Como posso pagar?`
    : inReview
      ? `Olá! Paguei o Pix do sinal da reserva ${view.code} pelo site. Vocês podem conferir o pagamento?`
      : pending && manual
        ? `Olá! Fiz a reserva ${view.code} pelo site e paguei o sinal de ${formatBRL(view.depositAmount)} por Pix. Segue o comprovante.`
        : view.status === 'EXPIRED'
          ? `Olá! O prazo da minha reserva ${view.code} acabou. Podemos ver o sinal?`
          : `Olá! Tenho uma dúvida sobre a minha reserva ${view.code}.`;

  return (
    <>
      <PublicHeader name={name} brand={view.hotel.brand} as="p" compact />
      <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-8 px-4 py-8 sm:px-8 sm:py-12">
        <StatusPoller
          statusUrl={`/reservar/${tenantSlug}/r/${token}/status`}
          status={view.status}
        />

        {/* `aria-live`: quando o polling traz o novo status, o leitor de tela anuncia. */}
        <header aria-live="polite" className="flex flex-col gap-3">
          <p
            className={cn(
              'inline-flex w-fit items-center gap-1.5 rounded-full px-3 py-1 text-sm font-medium',
              TONE_CLASS[tone],
            )}
          >
            <Icon aria-hidden="true" className="size-4" />
            {badge}
          </p>
          <h1 className="font-heading text-4xl leading-[1.1] font-semibold tracking-tight text-balance sm:text-5xl">
            {title}
          </h1>
          <p className="max-w-2xl text-base leading-relaxed text-pretty text-muted-foreground">
            {lead}
          </p>
        </header>

        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_22rem] lg:items-start">
          <div className="flex min-w-0 flex-col gap-6">
            {payable ? (
              <section
                aria-labelledby="pix-titulo"
                className="flex flex-col gap-5 rounded-2xl border border-border bg-card p-5 sm:p-6"
              >
                <div className="flex flex-col gap-1">
                  <h2
                    id="pix-titulo"
                    className="font-sans text-sm font-medium text-muted-foreground"
                  >
                    Valor do sinal
                  </h2>
                  <p
                    data-testid="deposit-amount"
                    className="font-heading text-4xl font-semibold tracking-tight tabular-nums sm:text-5xl"
                  >
                    {formatBRL(view.depositAmount)}
                  </p>
                </div>
                {view.holdExpiresAt ? (
                  <Countdown
                    holdExpiresAt={view.holdExpiresAt}
                    serverNow={renderedAt()}
                    deadlineLabel={holdUntilLabel(view.holdExpiresAt, view.hotel.timezone)}
                  />
                ) : null}

                {qr ? <MpPixQr qr={qr} /> : null}

                {pending && pixState === 'NEEDS_PAYER' ? (
                  <PayerForm tenantSlug={tenantSlug} token={token} needsEmail={view.needsEmail} />
                ) : null}

                {pending && pixState === 'FAILED' ? (
                  <div className="flex flex-col gap-3 border-t border-border pt-5">
                    <p className="flex items-start gap-2 text-[0.9375rem] leading-relaxed">
                      <CircleAlert
                        aria-hidden="true"
                        className="mt-0.5 size-5 shrink-0 text-primary"
                      />
                      <span>
                        <span className="font-medium">Não conseguimos gerar o Pix agora.</span> Seus
                        quartos continuam separados. Tente de novo em instantes
                        {manual ? ' ou pague pela chave Pix do hotel, logo abaixo.' : '.'}
                      </span>
                    </p>
                    <RetryPixButton tenantSlug={tenantSlug} token={token} />
                  </div>
                ) : null}

                {pending && pixState === 'UNAVAILABLE' ? (
                  <p
                    data-testid="pix-unavailable"
                    className="flex items-start gap-2 border-t border-border pt-5 text-[0.9375rem] leading-relaxed"
                  >
                    <CircleAlert
                      aria-hidden="true"
                      className="mt-0.5 size-5 shrink-0 text-primary"
                    />
                    <span>
                      <span className="font-medium">Não conseguimos gerar o Pix agora.</span> Fale
                      com o hotel para combinar o pagamento. Seus quartos continuam separados até o
                      fim do prazo.
                    </span>
                  </p>
                ) : null}

                {inReview ? (
                  <p
                    data-testid="pix-in-review"
                    className="flex items-start gap-2 border-t border-border pt-5 text-[0.9375rem] leading-relaxed"
                  >
                    <CircleAlert
                      aria-hidden="true"
                      className="mt-0.5 size-5 shrink-0 text-primary"
                    />
                    <span>
                      <span className="font-medium">Recebemos o seu Pix.</span> O valor pago precisa
                      de uma conferência do hotel antes de confirmar a reserva. Não pague de novo:
                      se precisar, fale com o hotel.
                    </span>
                  </p>
                ) : null}

                {manual ? (
                  <>
                    <div className="flex flex-col gap-3 border-t border-border pt-5">
                      <p className="text-sm text-muted-foreground">
                        Chave Pix ({PIX_KEY_TYPES[manual.keyType]})
                      </p>
                      <p
                        data-testid="pix-key"
                        className="rounded-lg bg-muted px-4 py-3 font-mono text-base break-all"
                      >
                        {manual.key}
                      </p>
                      {manual.holderName ? (
                        <p className="text-sm text-muted-foreground">
                          Favorecido: <span className="text-foreground">{manual.holderName}</span>
                        </p>
                      ) : null}
                      <CopyButton value={manual.key} label="Copiar chave Pix" />
                    </div>
                    <Steps
                      steps={[
                        'Copie a chave e abra o app do seu banco.',
                        `Faça um Pix de ${formatBRL(view.depositAmount)} para ${manual.holderName ?? name}.`,
                        'Envie o comprovante pelo WhatsApp. A recepção confere e confirma, e esta página muda sozinha.',
                      ]}
                    />
                  </>
                ) : null}

                {qr ? (
                  <Steps
                    steps={[
                      'Abra o app do seu banco e escolha pagar com Pix.',
                      `Leia o QR code ou cole o código copiado. O valor de ${formatBRL(view.depositAmount)} já vem preenchido.`,
                      'Pronto: quando o Pix cair, esta página mostra a reserva confirmada.',
                    ]}
                  />
                ) : null}
              </section>
            ) : null}

            {whatsapp ? (
              <Button asChild size="lg" variant={pending && !unavailable ? 'outline' : 'default'}>
                <a href={whatsappLink(whatsapp, message)} target="_blank" rel="noreferrer">
                  <MessageCircle aria-hidden="true" />
                  {pending && manual
                    ? 'Enviar comprovante pelo WhatsApp'
                    : 'Falar com o hotel pelo WhatsApp'}
                </a>
              </Button>
            ) : null}
          </div>

          <Summary view={view} />
        </div>
      </main>
    </>
  );
}

/** QR do Pix do Mercado Pago (PNG que o MP devolve) e o copia e cola, com "Copiar". */
function MpPixQr({ qr }: { qr: NonNullable<PublicReservationView['mpPix']> }) {
  return (
    <div className="flex flex-col items-center gap-4 border-t border-border pt-5">
      {qr.qrCodeBase64 ? (
        <Image
          src={`data:image/png;base64,${qr.qrCodeBase64}`}
          alt="QR code do Pix do sinal"
          width={224}
          height={224}
          unoptimized
          data-testid="pix-qr"
          className="size-56 rounded-xl border border-border bg-white p-2"
        />
      ) : null}
      <div className="flex w-full flex-col gap-3">
        <p className="text-sm text-muted-foreground">Pix copia e cola</p>
        <p
          data-testid="pix-copy-paste"
          className="max-h-28 overflow-y-auto rounded-lg bg-muted px-4 py-3 font-mono text-sm break-all"
        >
          {qr.qrCode}
        </p>
        <CopyButton value={qr.qrCode} label="Copiar código Pix" />
      </div>
    </div>
  );
}

function Steps({ steps }: { steps: string[] }) {
  return (
    <ol className="flex flex-col gap-3 border-t border-border pt-5 text-[0.9375rem]">
      {steps.map((step, i) => (
        <li key={step} className="flex items-start gap-3">
          <span
            aria-hidden="true"
            className="grid size-6 shrink-0 place-items-center rounded-full bg-primary text-xs font-semibold text-primary-foreground"
          >
            {i + 1}
          </span>
          <span className="leading-relaxed">{step}</span>
        </li>
      ))}
    </ol>
  );
}

function Summary({ view }: { view: PublicReservationView }) {
  return (
    <section
      aria-labelledby="resumo-titulo"
      className="flex flex-col gap-5 rounded-2xl border border-border bg-card p-5 sm:p-6"
    >
      <div className="flex items-start justify-between gap-4">
        <h2 id="resumo-titulo" className="font-heading text-xl font-semibold tracking-tight">
          Sua reserva
        </h2>
        <p className="flex flex-col items-end">
          <span className="text-xs text-muted-foreground">Código</span>
          <span
            data-testid="reservation-code"
            className="font-mono text-lg font-semibold tracking-[0.12em]"
          >
            {view.code}
          </span>
        </p>
      </div>
      <ul className="flex flex-col divide-y divide-border">
        {view.stays.map((s, i) => (
          <li key={i} className="flex flex-col gap-0.5 py-3 first:pt-0">
            <p className="font-medium">{s.roomTypeName}</p>
            <p className="text-sm text-muted-foreground tabular-nums">
              {stayDate(s.checkIn)} → {stayDate(s.checkOut)} · {nightsLabel(s.nights)}
            </p>
            <p className="text-sm text-muted-foreground">{peopleLabel(s.adults, s.children)}</p>
          </li>
        ))}
      </ul>
      <dl className="flex flex-col gap-2 border-t border-border pt-4 text-sm">
        <div className="flex items-baseline justify-between gap-4">
          <dt className="text-muted-foreground">Total da estadia</dt>
          <dd className="font-medium tabular-nums">{formatBRL(view.total)}</dd>
        </div>
        <div className="flex items-baseline justify-between gap-4">
          <dt className="text-muted-foreground">Sinal</dt>
          <dd className="tabular-nums">{formatBRL(view.depositAmount)}</dd>
        </div>
        {view.total > view.depositAmount ? (
          <div className="flex items-baseline justify-between gap-4">
            <dt className="text-muted-foreground">Restante, pago no hotel</dt>
            <dd className="tabular-nums">{formatBRL(view.total - view.depositAmount)}</dd>
          </div>
        ) : null}
      </dl>
      <div className="flex flex-col gap-1 border-t border-border pt-4 text-sm">
        <p className="text-muted-foreground">Hóspede</p>
        <p className="font-medium">{view.guest.name}</p>
        {view.guest.email ? <p className="text-muted-foreground">{view.guest.email}</p> : null}
      </div>
      <div className="flex flex-col gap-1 border-t border-border pt-4 text-sm">
        <p className="text-muted-foreground">Política de cancelamento</p>
        <p className="leading-relaxed">{describePolicy(view.policy)}</p>
      </div>
    </section>
  );
}
