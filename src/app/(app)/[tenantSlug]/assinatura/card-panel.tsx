'use client';

import { CreditCard, ExternalLink, PauseCircle, TriangleAlert } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { toast } from 'sonner';

import { FormAlert } from '@/components/form/form-alert';
import { TextField } from '@/components/form/text-field';
import { Button, buttonVariants } from '@/components/ui/button';
import { formatBRL } from '@/lib/money';
import { cn } from '@/lib/utils';
import { PLANS, type BillingCycle, type PlanKey } from '@/modules/billing/plans';
import type { CardView, SubscriptionView } from '@/modules/billing/subscription-view';

import {
  cancelCardSubscriptionAction,
  changeCardPlanAction,
  startCardSubscriptionAction,
} from './actions';

/** Onde o Dono gerencia as assinaturas na conta dele do Mercado Pago. */
const MP_SUBSCRIPTIONS_URL = 'https://www.mercadopago.com.br/subscriptions';

/** No lugar da "Próxima cobrança" quando a cobrança esperada não passou (recusa, `recycling`). */
export const CARD_RETRYING_TEXT = 'O Mercado Pago está tentando cobrar de novo.';

/** Data no fuso do hotel (DD/MM/AAAA). */
export function cardDate(iso: string | null, timezone: string): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleDateString('pt-BR', { timeZone: timezone });
}

/** O checkout só vale como endereço web (nunca `javascript:` ou outro esquema). */
function checkoutUrl(initPoint: string | null): string | null {
  if (!initPoint) return null;
  try {
    const url = new URL(initPoint);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : null;
  } catch {
    return null;
  }
}

function per(cycle: BillingCycle | null): string {
  return cycle === 'YEARLY' ? 'por ano' : 'por mês';
}

/** O estado do cartão para quem só lê (Gerente), na "Situação da assinatura". */
export function CardStatusLine({ card, timezone }: { card: CardView; timezone: string }) {
  if (!card.status || card.status === 'CANCELLED') return null;
  let text: string;
  if (card.status === 'AUTHORIZED') {
    text = card.nextChargeRetrying
      ? `Cobrança automática no cartão ativa. ${CARD_RETRYING_TEXT}`
      : `Cobrança automática no cartão ativa. Próxima cobrança em ${cardDate(card.nextChargeAt, timezone)}: ${formatBRL(card.amount ?? 0)}.`;
  } else if (card.status === 'PAUSED') {
    text = 'A cobrança no cartão está pausada no Mercado Pago.';
  } else {
    text = 'Cobrança no cartão: falta o dono concluir no Mercado Pago.';
  }
  return (
    <p data-testid="card-status" className="flex items-start gap-2 text-sm">
      <CreditCard aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      {text}
    </p>
  );
}

function CancelButton({
  tenantSlug,
  paidUntil,
  timezone,
  label,
  confirmText,
}: {
  tenantSlug: string;
  paidUntil: string;
  timezone: string;
  label: string;
  confirmText?: string;
}) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, startTransition] = useTransition();

  function cancel() {
    setError(null);
    startTransition(async () => {
      const result = await cancelCardSubscriptionAction(tenantSlug);
      if (result.ok) {
        setConfirming(false);
        toast.success(result.message);
        router.refresh();
      } else {
        setError(result.error);
      }
    });
  }

  if (!confirming) {
    return (
      <Button
        type="button"
        variant="outline"
        onClick={() => setConfirming(true)}
        className="w-full sm:w-fit"
      >
        {label}
      </Button>
    );
  }
  return (
    <div
      role="alertdialog"
      aria-labelledby="cartao-cancelar-texto"
      className="flex flex-col gap-3 rounded-xl border border-border bg-muted/40 p-4"
    >
      <p id="cartao-cancelar-texto" className="font-medium">
        {confirmText ??
          `Cancelar a cobrança automática? Você continua com acesso até ${cardDate(paidUntil, timezone)}.`}
      </p>
      {error ? <FormAlert>{error}</FormAlert> : null}
      <div className="flex flex-col gap-2 sm:flex-row">
        <Button
          type="button"
          variant="destructive"
          onClick={cancel}
          disabled={busy}
          aria-disabled={busy}
          className="w-full sm:w-fit"
        >
          {busy ? 'Cancelando…' : 'Sim, cancelar'}
        </Button>
        <Button
          type="button"
          variant="ghost"
          onClick={() => setConfirming(false)}
          disabled={busy}
          className="w-full sm:w-fit"
        >
          Voltar
        </Button>
      </div>
    </div>
  );
}

function StartCard({
  tenantSlug,
  view,
  plan,
  cycle,
}: {
  tenantSlug: string;
  view: SubscriptionView;
  plan: PlanKey;
  cycle: BillingCycle;
}) {
  const [email, setEmail] = useState(view.loginEmail ?? '');
  const [error, setError] = useState<string | null>(null);
  const [busy, startTransition] = useTransition();
  const option = view.plans?.find((p) => p.key === plan);
  const amount = option ? (cycle === 'YEARLY' ? option.yearly : option.monthly) : null;

  function start() {
    setError(null);
    startTransition(async () => {
      const result = await startCardSubscriptionAction(tenantSlug, {
        plan,
        cycle,
        payerEmail: email.trim(),
      });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      const url = checkoutUrl(result.initPoint);
      if (url) window.location.assign(url);
      else setError('Não deu para abrir o Mercado Pago. Tente de novo.');
    });
  }

  return (
    <div
      data-testid="card-start"
      className="flex flex-col gap-4 rounded-xl border border-border bg-muted/40 p-4"
    >
      <div className="flex flex-col gap-1">
        <p className="flex items-center gap-2 font-medium">
          <CreditCard aria-hidden="true" className="size-5 shrink-0" />
          Pagar no cartão automaticamente
        </p>
        {amount !== null ? (
          <p className="text-sm text-muted-foreground">
            Plano {PLANS[plan].label}: {formatBRL(amount)} {per(cycle)}, cobrado no cartão pelo
            Mercado Pago. Você pode cancelar quando quiser.
          </p>
        ) : null}
      </div>
      <TextField
        label="E-mail da sua conta Mercado Pago"
        name="payerEmail"
        type="email"
        inputMode="email"
        autoComplete="email"
        value={email}
        onChange={(event) => setEmail(event.target.value)}
        description="Use o mesmo e-mail da sua conta Mercado Pago."
      />
      {error ? <FormAlert>{error}</FormAlert> : null}
      <Button
        type="button"
        size="lg"
        onClick={start}
        disabled={busy || !view.hasDocument}
        aria-disabled={busy || !view.hasDocument}
        className="w-full sm:w-fit"
      >
        {busy ? 'Abrindo o Mercado Pago…' : 'Ativar no Mercado Pago'}
      </Button>
      {!view.hasDocument ? (
        <p className="text-sm text-muted-foreground">
          Salve o documento acima para ativar o cartão.
        </p>
      ) : null}
    </div>
  );
}

function ChangePlan({
  tenantSlug,
  card,
  plan,
  cycle,
}: {
  tenantSlug: string;
  card: CardView;
  plan: PlanKey;
  cycle: BillingCycle;
}) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, startTransition] = useTransition();

  if (card.cycle && cycle !== card.cycle) {
    return (
      <p className="text-sm text-muted-foreground">
        Para mudar para {cycle === 'YEARLY' ? 'anual' : 'mensal'}, ative o cartão de novo.
      </p>
    );
  }
  if (!card.plan || plan === card.plan) return null;

  function change() {
    setError(null);
    startTransition(async () => {
      const result = await changeCardPlanAction(tenantSlug, { plan });
      if (result.ok) {
        toast.success(result.message);
        router.refresh();
      } else {
        setError(result.error);
      }
    });
  }

  return (
    <div className="flex flex-col gap-2">
      {error ? <FormAlert>{error}</FormAlert> : null}
      <Button
        type="button"
        variant="secondary"
        onClick={change}
        disabled={busy}
        aria-disabled={busy}
        className="w-full sm:w-fit"
      >
        {busy ? 'Trocando o plano…' : `Trocar o plano do cartão para ${PLANS[plan].label}`}
      </Button>
      <p className="text-sm text-muted-foreground">
        O valor novo vale a partir da próxima cobrança.
      </p>
    </div>
  );
}

/**
 * O cartão recorrente na página "Assinatura" (só o Dono): ativar, continuar ou desistir do
 * checkout, ver a próxima cobrança, trocar o plano e cancelar. Status sempre em texto e ícone.
 */
export function CardPanel({
  tenantSlug,
  view,
  card,
  plan,
  cycle,
}: {
  tenantSlug: string;
  view: SubscriptionView;
  card: CardView;
  plan: PlanKey;
  cycle: BillingCycle;
}) {
  const status = card.status === 'CANCELLED' ? null : card.status;
  const continueUrl = checkoutUrl(card.initPoint);

  if (!status) {
    if (!card.available || !card.canManage) return null;
    return <StartCard tenantSlug={tenantSlug} view={view} plan={plan} cycle={cycle} />;
  }

  if (status === 'PENDING') {
    return (
      <div
        data-testid="card-pending"
        className="flex flex-col gap-3 rounded-xl border border-border bg-muted/40 p-4"
      >
        <p className="flex items-center gap-2 font-medium">
          <TriangleAlert aria-hidden="true" className="size-5 shrink-0" />
          Falta concluir no Mercado Pago.
        </p>
        <div className="flex flex-col gap-2 sm:flex-row">
          {continueUrl ? (
            <a
              href={continueUrl}
              rel="noopener noreferrer"
              className={cn(buttonVariants({ size: 'lg' }), 'w-full sm:w-fit')}
            >
              Continuar
            </a>
          ) : null}
          {card.canManage ? (
            <CancelButton
              tenantSlug={tenantSlug}
              paidUntil={view.paidUntil}
              timezone={view.timezone}
              label="Desistir"
              confirmText="Desistir do cartão? Você pode pagar por Pix ou ativar de novo depois."
            />
          ) : null}
        </div>
      </div>
    );
  }

  if (status === 'PAUSED') {
    return (
      <div
        data-testid="card-paused"
        className="flex flex-col gap-3 rounded-xl border border-border bg-muted/40 p-4"
      >
        <p className="flex items-center gap-2 font-medium">
          <PauseCircle aria-hidden="true" className="size-5 shrink-0" />A cobrança no cartão está
          pausada no Mercado Pago.
        </p>
        <p className="text-sm text-muted-foreground">
          Reative no Mercado Pago ou pague por Pix abaixo.
        </p>
        <div className="flex flex-col gap-2 sm:flex-row">
          <a
            href={MP_SUBSCRIPTIONS_URL}
            target="_blank"
            rel="noopener noreferrer"
            className={cn(buttonVariants({ variant: 'outline' }), 'w-full sm:w-fit')}
          >
            Abrir o Mercado Pago
            <ExternalLink aria-hidden="true" className="size-4" />
            <span className="sr-only"> (abre em outra aba)</span>
          </a>
          {card.canManage ? (
            <CancelButton
              tenantSlug={tenantSlug}
              paidUntil={view.paidUntil}
              timezone={view.timezone}
              label="Cancelar cobrança automática"
            />
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid="card-authorized"
      className="flex flex-col gap-4 rounded-xl border border-primary/40 bg-primary/5 p-4"
    >
      <p className="flex items-start gap-2 font-medium">
        <CreditCard aria-hidden="true" className="mt-0.5 size-5 shrink-0" />
        {card.nextChargeRetrying ? (
          <span>Cobrança automática ativa. {CARD_RETRYING_TEXT}</span>
        ) : (
          <span>
            Cobrança automática ativa. Próxima cobrança em{' '}
            {cardDate(card.nextChargeAt, view.timezone)}: {formatBRL(card.amount ?? 0)}.
          </span>
        )}
      </p>
      {card.plan && card.cycle ? (
        <p className="text-sm text-muted-foreground">
          Plano {PLANS[card.plan].label}, {card.cycle === 'YEARLY' ? 'anual' : 'mensal'}.
        </p>
      ) : null}
      {card.canManage ? (
        <>
          <ChangePlan tenantSlug={tenantSlug} card={card} plan={plan} cycle={cycle} />
          <CancelButton
            tenantSlug={tenantSlug}
            paidUntil={view.paidUntil}
            timezone={view.timezone}
            label="Cancelar cobrança automática"
          />
        </>
      ) : null}
    </div>
  );
}
