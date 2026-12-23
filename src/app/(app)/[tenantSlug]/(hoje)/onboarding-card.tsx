'use client';

import { CheckCircle2, Circle } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useActionState, useEffect, useState } from 'react';

import { Button } from '@/components/ui/button';
import type { Onboarding, OnboardingKey } from '@/modules/onboarding/checklist';

import { dismissOnboardingAction } from './actions';

const LABEL: Record<OnboardingKey, { title: string; hint: string }> = {
  contact: { title: 'Dados de contato', hint: 'Endereço e WhatsApp do hotel.' },
  rooms: { title: 'Quartos e tarifas', hint: 'Um tipo de quarto com preço e ao menos um quarto.' },
  payments: { title: 'Recebimento', hint: 'Conecte o Mercado Pago ou cadastre a chave Pix.' },
  storefront: { title: 'Vitrine ligada', hint: 'Deixe a reserva direta aberta ao público.' },
  calendars: { title: 'Calendários', hint: 'Opcional: importe os do Booking ou Airbnb.' },
};

export function OnboardingCard({
  tenantSlug,
  onboarding,
}: {
  tenantSlug: string;
  onboarding: Onboarding;
}) {
  const router = useRouter();
  const [result, dismiss, pending] = useActionState(
    dismissOnboardingAction.bind(null, tenantSlug),
    null,
  );
  const [feedback, setFeedback] = useState<string | null>(null);

  useEffect(() => {
    if (result?.ok) router.refresh();
  }, [result, router]);

  useEffect(() => {
    if (feedback !== 'Link copiado.') return;
    const timer = window.setTimeout(() => setFeedback(null), 3500);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(onboarding.storefrontUrl);
      setFeedback('Link copiado.');
    } catch {
      setFeedback('Não conseguimos copiar. Selecione o link e copie manualmente.');
    }
  }

  return (
    <section
      aria-labelledby="primeiros-passos-titulo"
      className="flex flex-col gap-5 rounded-2xl border border-border bg-card p-5 text-card-foreground sm:p-7"
    >
      <header className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="primeiros-passos-titulo" className="text-2xl font-semibold tracking-tight">
          Primeiros passos
        </h2>
        <p className="text-sm font-medium tabular-nums text-muted-foreground">
          {onboarding.requiredDone} de {onboarding.requiredTotal}
        </p>
      </header>

      <ul className="flex flex-col gap-1">
        {onboarding.items.map((item) => {
          const Icon = item.done ? CheckCircle2 : Circle;
          const text = LABEL[item.key];
          return (
            <li key={item.key}>
              <Link
                href={item.href}
                className="flex min-h-11 items-start gap-3 rounded-lg px-2 py-2 hover:bg-secondary/60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              >
                <Icon
                  aria-hidden="true"
                  className={`mt-0.5 size-5 shrink-0 ${item.done ? 'text-primary' : 'text-muted-foreground'}`}
                  strokeWidth={1.75}
                />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="font-medium">
                    {text.title}
                    {item.optional ? ' (opcional)' : ''}
                    <span className="ml-2 text-sm font-normal text-muted-foreground">
                      {item.done ? 'Feito' : 'Pendente'}
                    </span>
                  </span>
                  <span className="text-sm text-muted-foreground">{text.hint}</span>
                </span>
              </Link>
            </li>
          );
        })}
      </ul>

      <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap">
        <Button type="button" variant="outline" className="min-h-11" onClick={copy}>
          Copiar link da vitrine
        </Button>
        <form action={dismiss}>
          <Button type="submit" variant="ghost" className="min-h-11 w-full" disabled={pending}>
            Esconder
          </Button>
        </form>
      </div>
      <p role="status" className="min-h-5 text-sm text-muted-foreground">
        {feedback ?? (result?.ok ? result.message : result?.error)}
      </p>
      <p className="break-all text-xs text-muted-foreground">{onboarding.storefrontUrl}</p>
    </section>
  );
}
