'use client';

import { useActionState, useEffect, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import type { PaymentLink } from '@/modules/payments/payment-link';

import { createPaymentLinkAction } from './actions';

export function PaymentLinkCard({
  tenantSlug,
  reservationId,
  initialLink,
}: {
  tenantSlug: string;
  reservationId: string;
  initialLink: PaymentLink | null;
}) {
  const [result, generate, pending] = useActionState(
    createPaymentLinkAction.bind(null, tenantSlug),
    null,
  );
  const [feedback, setFeedback] = useState('');
  const copyButton = useRef<HTMLButtonElement>(null);
  const link = initialLink ?? (result?.ok ? result.value : null);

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
    <div className="min-w-0 rounded-lg border border-border p-3.5">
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
            {pending ? 'Gerando link de pagamento…' : 'Gerar link de pagamento'}
          </Button>
          {result && !result.ok ? (
            <p className="mt-2 text-sm text-destructive" role="alert">
              {result.error}
            </p>
          ) : null}
        </form>
      )}
      <p className="text-sm text-muted-foreground empty:sr-only" role="status">
        {feedback || (result?.ok ? 'Link de pagamento gerado.' : '')}
      </p>
    </div>
  );
}
