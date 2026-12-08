import { BadgeCheck, CircleX, Clock3, MessageCircle, TimerOff } from 'lucide-react';
import type { Metadata } from 'next';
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
import { PublicHeader } from '../../public-header';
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

type Tone = 'pending' | 'ok' | 'ended';

function headline(status: PublicReservationView['status']): {
  title: string;
  lead: string;
  tone: Tone;
  Icon: typeof BadgeCheck;
} {
  switch (status) {
    case 'PENDING':
      return {
        title: 'Pague o sinal por Pix',
        lead: 'Seus quartos estão separados. Pague o sinal para garantir a reserva; a recepção confere o Pix e confirma.',
        tone: 'pending',
        Icon: Clock3,
      };
    case 'CONFIRMED':
    case 'CHECKED_IN':
    case 'CHECKED_OUT':
      return {
        title: 'Reserva confirmada',
        lead: 'O hotel recebeu o seu sinal. Guarde este link: ele é o comprovante da reserva.',
        tone: 'ok',
        Icon: BadgeCheck,
      };
    case 'EXPIRED':
      return {
        title: 'O prazo acabou',
        lead: 'O sinal não foi confirmado a tempo e os quartos foram liberados. Se você já pagou, fale com o hotel e envie o comprovante.',
        tone: 'ended',
        Icon: TimerOff,
      };
    case 'CANCELLED':
    case 'NO_SHOW':
      return {
        title: 'Reserva cancelada',
        lead: 'Esta reserva foi cancelada. Para qualquer dúvida, fale com o hotel.',
        tone: 'ended',
        Icon: CircleX,
      };
  }
}

const STATUS_BADGE: Record<Tone, { label: string; className: string }> = {
  pending: { label: 'Aguardando o sinal', className: 'bg-warning-soft text-foreground' },
  ok: { label: 'Confirmada', className: 'bg-success-soft text-success' },
  ended: { label: 'Encerrada', className: 'bg-muted text-muted-foreground' },
};

/**
 * Página da reserva do hóspede: código, resumo, sinal e a chave Pix do hotel com contagem
 * regressiva; depois, "Reserva confirmada" ou "O prazo acabou". Token alheio ou inexistente
 * → 404, igual (Review Focus 5).
 */
export default async function PublicReservationPage({
  params,
}: PageProps<'/reservar/[tenantSlug]/r/[token]'>) {
  const { tenantSlug, token } = await params;
  const view = await loadView(tenantSlug, token);
  if (!view) notFound();

  const { title, lead, tone, Icon } = headline(view.status);
  const badge = STATUS_BADGE[tone];
  const name = view.hotel.brand?.displayName ?? view.hotel.name;
  const pending = view.status === 'PENDING';
  const whatsapp = view.hotel.whatsappContact;
  const message = pending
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
              badge.className,
            )}
          >
            <Icon aria-hidden="true" className="size-4" />
            {badge.label}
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
            {pending && view.pix ? (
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
                <div className="flex flex-col gap-3 border-t border-border pt-5">
                  <p className="text-sm text-muted-foreground">
                    Chave Pix ({PIX_KEY_TYPES[view.pix.keyType]})
                  </p>
                  <p
                    data-testid="pix-key"
                    className="rounded-lg bg-muted px-4 py-3 font-mono text-base break-all"
                  >
                    {view.pix.key}
                  </p>
                  {view.pix.holderName ? (
                    <p className="text-sm text-muted-foreground">
                      Favorecido: <span className="text-foreground">{view.pix.holderName}</span>
                    </p>
                  ) : null}
                  <CopyButton value={view.pix.key} label="Copiar chave Pix" />
                </div>
                <ol className="flex flex-col gap-3 border-t border-border pt-5 text-[0.9375rem]">
                  {[
                    'Copie a chave e abra o app do seu banco.',
                    `Faça um Pix de ${formatBRL(view.depositAmount)} para ${view.pix.holderName ?? name}.`,
                    'Envie o comprovante pelo WhatsApp. A recepção confere e confirma, e esta página muda sozinha.',
                  ].map((step, i) => (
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
              </section>
            ) : null}

            {whatsapp ? (
              <Button asChild size="lg" variant={pending ? 'outline' : 'default'}>
                <a href={whatsappLink(whatsapp, message)} target="_blank" rel="noreferrer">
                  <MessageCircle aria-hidden="true" />
                  {pending ? 'Enviar comprovante pelo WhatsApp' : 'Falar com o hotel pelo WhatsApp'}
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
