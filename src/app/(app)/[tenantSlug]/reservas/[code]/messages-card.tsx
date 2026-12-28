import { BellOff, Mail, MessageCircle } from 'lucide-react';

import type { MessageChannel } from '@/generated/prisma/enums';
import { SUPPRESSED_TEXT, type ReservationMessages } from '@/modules/messages/view';

import { dateTimeIn } from '../_lib/labels';

const CHANNEL: Record<MessageChannel, { label: string; icon: typeof Mail }> = {
  WHATSAPP: { label: 'WhatsApp', icon: MessageCircle },
  EMAIL: { label: 'E-mail', icon: Mail },
};

/** "12/01", no fuso do hotel. */
function dayMonth(instant: Date, timezone: string): string {
  return new Intl.DateTimeFormat('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    timeZone: timezone,
  }).format(instant);
}

function optInText(optIn: ReservationMessages['optIn'], timezone: string): string {
  if (optIn.state === 'OPTED_IN') {
    return optIn.at
      ? `Autorizou WhatsApp em ${dayMonth(optIn.at, timezone)}`
      : 'Autorizou WhatsApp';
  }
  if (optIn.state === 'OPTED_OUT') {
    return optIn.at
      ? `Pediu para parar o WhatsApp em ${dayMonth(optIn.at, timezone)}`
      : 'Pediu para parar o WhatsApp';
  }
  return 'Não autorizou WhatsApp';
}

/**
 * Cartão "Mensagens" da ficha (spec 5B §5.5.8): a situação da autorização do WhatsApp do
 * principal, o aviso de número suprimido (PARAR) e a lista de avisos com o nome em palavras, o
 * canal (ícone e texto), o status em palavras (nunca só cor) e o horário.
 */
export function MessagesCard({
  messages,
  timezone,
}: {
  messages: ReservationMessages;
  timezone: string;
}) {
  return (
    <section aria-labelledby="mensagens" data-field="messages-card" className="flex flex-col gap-3">
      <h2 id="mensagens" className="text-xl font-semibold tracking-tight">
        Mensagens
      </h2>
      <p className="flex items-center gap-2 text-sm" data-field="messages-opt-in">
        <MessageCircle aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        {optInText(messages.optIn, timezone)}
      </p>
      {messages.suppressed ? (
        <p
          role="status"
          className="flex items-start gap-2 rounded-lg border border-warning bg-warning-soft px-3.5 py-3 text-sm"
        >
          <BellOff aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          <span>{SUPPRESSED_TEXT}</span>
        </p>
      ) : null}
      {messages.items.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nenhum aviso enviado ainda.</p>
      ) : (
        <ul aria-label="Avisos enviados" className="flex flex-col divide-y divide-border">
          {messages.items.map((item) => {
            const channel = CHANNEL[item.channel];
            const Icon = channel.icon;
            return (
              <li
                key={item.id}
                data-field="message-item"
                className="flex flex-col gap-0.5 py-2.5 text-sm first:pt-0 last:pb-0"
              >
                <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="font-medium">{item.label}</span>
                  <span className="inline-flex items-center gap-1 text-muted-foreground">
                    <Icon aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                    {channel.label}
                  </span>
                </span>
                <span className="flex flex-wrap items-center gap-x-2">
                  <span data-field="message-status">{item.statusText}</span>
                  <span className="text-muted-foreground tabular-nums">
                    {dateTimeIn(item.at, timezone)}
                  </span>
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
