'use client';

import { CircleCheck, Copy, Link2, MessageCircle, Send } from 'lucide-react';
import { useActionState, useEffect, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import type { MessageChannel } from '@/generated/prisma/enums';

import { issuePrecheckinLinkAction, sendPrecheckinMessageAction } from './actions';
import { channelsText, sentText } from './message-channels';

/**
 * Pré-check-in pelo link, na ficha da reserva: gera o link para o hóspede preencher a ficha no
 * celular, com "Copiar link" e "Abrir no WhatsApp" (só com telefone). O link só aparece logo
 * depois de gerado (o banco guarda só o hash); gerar de novo troca o link. Depois que o hóspede
 * envia, não há link novo: correções são pela ficha, aqui na recepção.
 *
 * "Enviar ao hóspede" (Fase 5B) gera o link e o põe na fila pelo WhatsApp autorizado e pelo
 * e-mail; só aparece com algum desses canais. Copiar e "Abrir no WhatsApp" continuam valendo.
 */
export function PrecheckinCard({
  tenantSlug,
  reservationId,
  expiresLabel,
  expired,
  submittedLabel,
  sendChannels,
}: {
  tenantSlug: string;
  reservationId: string;
  /** "13/02/2034 23:59": link emitido e ainda não enviado. */
  expiresLabel: string | null;
  /** O link emitido venceu sem o hóspede enviar. */
  expired: boolean;
  /** Quando o hóspede enviou a ficha pelo link. */
  submittedLabel: string | null;
  /** Por onde "Enviar ao hóspede" mandaria o link agora; vazio esconde o botão. */
  sendChannels: MessageChannel[];
}) {
  const [generated, generate, generating] = useActionState(
    issuePrecheckinLinkAction.bind(null, tenantSlug),
    null,
  );
  const [sent, send, sending] = useActionState(
    sendPrecheckinMessageAction.bind(null, tenantSlug),
    null,
  );
  const [feedback, setFeedback] = useState('');
  const copyButton = useRef<HTMLButtonElement>(null);
  const pending = generating || sending;
  // O último dos dois botões manda: o link que aparece é o dele.
  const result = sent && (!generated || sent.at >= generated.at) ? sent : generated;
  const link = result?.ok ? result.value : null;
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

  const issued = expiresLabel !== null && !expired;

  return (
    <div
      data-field="precheckin"
      className="flex min-w-0 flex-col gap-3 rounded-lg border border-border p-3.5"
    >
      <div className="flex flex-col gap-1">
        <p className="text-sm font-medium">Pré-check-in pelo link</p>
        {submittedLabel ? (
          <p className="flex items-center gap-2 text-sm">
            <CircleCheck aria-hidden="true" className="size-4 shrink-0 text-primary" />
            Ficha enviada pelo hóspede em {submittedLabel}.
          </p>
        ) : expired ? (
          <p className="text-sm text-muted-foreground">
            Link vencido. Gere um novo se o hóspede ainda precisar preencher.
          </p>
        ) : expiresLabel ? (
          <p className="text-sm text-muted-foreground">
            Link enviado, aguardando o hóspede. Vale até {expiresLabel}.
          </p>
        ) : (
          <p className="text-sm text-muted-foreground">
            O hóspede preenche a ficha pelo celular antes de chegar.
          </p>
        )}
      </div>
      {link ? (
        <>
          <a
            href={link.url}
            target="_blank"
            rel="noopener noreferrer"
            className="block min-h-11 py-3 text-sm break-all text-primary underline underline-offset-4"
          >
            {link.url}
          </a>
          <div className="flex flex-wrap gap-2">
            <Button ref={copyButton} type="button" variant="outline" onClick={() => copy(link.url)}>
              <Copy aria-hidden="true" />
              Copiar link
            </Button>
            {link.whatsappUrl ? (
              <Button asChild variant="outline">
                <a href={link.whatsappUrl} target="_blank" rel="noopener noreferrer">
                  <MessageCircle aria-hidden="true" />
                  Abrir no WhatsApp
                </a>
              </Button>
            ) : null}
          </div>
        </>
      ) : submittedLabel ? null : (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap gap-2">
            <form action={generate}>
              <input type="hidden" name="reservationId" value={reservationId} />
              <Button type="submit" variant="outline" disabled={pending}>
                <Link2 aria-hidden="true" />
                {generating
                  ? 'Gerando link…'
                  : issued || expired
                    ? 'Gerar novo link'
                    : 'Gerar link do pré-check-in'}
              </Button>
            </form>
            {sendChannels.length > 0 ? (
              <form action={send}>
                <input type="hidden" name="reservationId" value={reservationId} />
                <Button type="submit" variant="outline" disabled={pending}>
                  <Send aria-hidden="true" />
                  {sending ? 'Enviando…' : 'Enviar ao hóspede'}
                </Button>
              </form>
            ) : null}
          </div>
          {sendChannels.length > 0 ? (
            <p className="text-sm text-muted-foreground">
              Enviar ao hóspede vai por {channelsText(sendChannels)}.
            </p>
          ) : null}
          {issued ? (
            <p className="text-sm text-muted-foreground">O link anterior deixa de valer.</p>
          ) : null}
          {result && !result.ok ? (
            <p className="text-sm text-destructive" role="alert">
              {result.error}
            </p>
          ) : null}
        </div>
      )}
      <p className="text-sm text-muted-foreground empty:sr-only" role="status">
        {feedback ||
          (sentNow
            ? sentText(sentNow)
            : result?.ok
              ? 'Link gerado. Copie ou mande pelo WhatsApp.'
              : '')}
      </p>
    </div>
  );
}
