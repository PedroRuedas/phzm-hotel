'use client';

import { Send } from 'lucide-react';
import { useActionState, useEffect, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import type { MessageChannel } from '@/generated/prisma/enums';
import type { PaymentLink } from '@/modules/payments/payment-link';

import { createPaymentLinkAction, sendPaymentLinkMessageAction } from './actions';
import { channelsText, sentText } from './message-channels';

/**
 * Link de pagamento do sinal, na ficha da reserva que aguarda o sinal: "Gerar link", copiar e
 * mandar pelo WhatsApp da recepção (`wa.me`). "Enviar ao hóspede" (Fase 5B) põe o mesmo link na
 * fila pelo WhatsApp autorizado e pelo e-mail; só aparece com algum desses canais, e mandar de
 * novo o mesmo link não repete o envio.
 */
export function PaymentLinkCard({
  tenantSlug,
  reservationId,
  initialLink,
  sendChannels,
}: {
  tenantSlug: string;
  reservationId: string;
  initialLink: PaymentLink | null;
  /** Por onde "Enviar ao hóspede" mandaria o link agora; vazio esconde o botão. */
  sendChannels: MessageChannel[];
}) {
  const [generated, generate, generating] = useActionState(
    createPaymentLinkAction.bind(null, tenantSlug),
    null,
  );
  const [sent, send, sending] = useActionState(
    sendPaymentLinkMessageAction.bind(null, tenantSlug),
    null,
  );
  const [feedback, setFeedback] = useState('');
  const copyButton = useRef<HTMLButtonElement>(null);
  const pending = generating || sending;
  // O último dos dois botões manda no retorno; o link é o mesmo nos dois.
  const result = sent && (!generated || sent.at >= generated.at) ? sent : generated;
  const link = initialLink ?? (result?.ok ? result.value : null);
  const sentNow = result === sent && sent?.ok ? sent.value.queued : null;

  useEffect(() => {
    if (result?.ok) copyButton.current?.focus();
  }, [result]);

  async function copy(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      setFeedback('Link copiado.');
    } catch {
      setFeedback('Não conseguimos copiar. Selecione o link e copie manualmente.');
    }
  }

  return (
    <div className="flex min-w-0 flex-col gap-2 rounded-lg border border-border p-3.5">
      {link ? (
        <>
          <a
            href={link.url}
            className="block min-h-11 break-all py-3 text-sm text-primary underline underline-offset-4"
          >
            {link.url}
          </a>
          <div className="flex flex-wrap gap-2">
            <Button ref={copyButton} type="button" variant="outline" onClick={() => copy(link.url)}>
              Copiar
            </Button>
            {link.whatsappUrl ? (
              <Button asChild variant="outline">
                <a href={link.whatsappUrl} target="_blank" rel="noopener noreferrer">
                  Enviar pelo WhatsApp
                </a>
              </Button>
            ) : null}
          </div>
        </>
      ) : (
        <form action={generate}>
          <input type="hidden" name="reservationId" value={reservationId} />
          <Button type="submit" variant="outline" disabled={pending}>
            {generating ? 'Gerando link de pagamento…' : 'Gerar link de pagamento'}
          </Button>
        </form>
      )}
      {sendChannels.length > 0 ? (
        <form action={send} className="flex flex-col gap-2">
          <input type="hidden" name="reservationId" value={reservationId} />
          <Button type="submit" variant="outline" className="w-fit" disabled={pending}>
            <Send aria-hidden="true" />
            {sending ? 'Enviando…' : 'Enviar ao hóspede'}
          </Button>
          <p className="text-sm text-muted-foreground">Vai por {channelsText(sendChannels)}.</p>
        </form>
      ) : null}
      {result && !result.ok ? (
        <p className="text-sm text-destructive" role="alert">
          {result.error}
        </p>
      ) : null}
      <p className="text-sm text-muted-foreground empty:sr-only" role="status">
        {feedback || (sentNow ? sentText(sentNow) : result?.ok ? 'Link de pagamento gerado.' : '')}
      </p>
    </div>
  );
}
