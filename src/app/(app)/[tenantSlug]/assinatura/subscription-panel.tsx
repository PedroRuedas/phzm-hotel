'use client';

import {
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CreditCard,
  Hourglass,
  Lock,
  TriangleAlert,
} from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useState, useTransition } from 'react';
import { toast } from 'sonner';

import { CopyButton } from '@/components/payments/copy-button';
import { FormAlert } from '@/components/form/form-alert';
import { SubmitButton } from '@/components/form/submit-button';
import { TextField } from '@/components/form/text-field';
import { useActionForm } from '@/components/form/use-action-form';
import { PixQr } from '@/components/payments/pix-qr';
import { Button } from '@/components/ui/button';
import { formatBRL } from '@/lib/money';
import { cn } from '@/lib/utils';
import type { BillingCycle, PlanKey } from '@/modules/billing/plans';
import { paymentMethodLabel, paymentStatusLabel } from '@/modules/billing/status-text';
import type {
  ChargeView,
  PixChargeView,
  SubscriptionView,
} from '@/modules/billing/subscription-view';

import {
  createSubscriptionChargeAction,
  getSubscriptionChargeStatusAction,
  saveBillingDocumentAction,
} from './actions';
import { CARD_RETRYING_TEXT, cardDate, CardPanel, CardStatusLine } from './card-panel';

const POLL_MS = 5_000;

const CYCLE_LABEL: Record<BillingCycle, string> = { MONTHLY: 'Mensal', YEARLY: 'Anual' };

function StatusLine({ view }: { view: SubscriptionView }) {
  const bad = view.tenantStatus === 'RESTRICTED' || view.tenantStatus === 'SUSPENDED';
  const warn = view.tenantStatus === 'PAST_DUE';
  const Icon = bad
    ? Lock
    : warn
      ? TriangleAlert
      : view.tenantStatus === 'TRIAL'
        ? Hourglass
        : CircleCheck;
  return (
    <p
      data-testid="subscription-status"
      className={cn(
        'flex items-center gap-2 text-lg font-semibold',
        bad
          ? 'text-destructive'
          : warn
            ? 'text-warning-foreground dark:text-foreground'
            : 'text-primary',
      )}
    >
      <Icon aria-hidden="true" className="size-5 shrink-0" />
      {view.statusText}
    </p>
  );
}

function DocumentForm({ tenantSlug }: { tenantSlug: string }) {
  const router = useRouter();
  const { formProps, pending, fieldErrors, formAlert } = useActionForm(
    saveBillingDocumentAction.bind(null, tenantSlug),
    { resetOnSuccess: true, onSuccess: () => router.refresh() },
  );
  return (
    <form
      {...formProps}
      aria-label="Documento do responsável pela cobrança"
      className="flex flex-col gap-4"
    >
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
      <TextField
        label="CPF ou CNPJ do responsável pela cobrança"
        name="document"
        inputMode="numeric"
        autoComplete="off"
        error={fieldErrors.document}
        description="O Mercado Pago exige o documento de quem paga. Guardamos cifrado e só mostramos o tipo."
      />
      <SubmitButton pending={pending} pendingLabel="Salvando…" className="w-full sm:w-fit">
        Salvar documento
      </SubmitButton>
    </form>
  );
}

function ManualPayment({ manual }: { manual: NonNullable<SubscriptionView['manual']> }) {
  return (
    <div className="flex flex-col gap-3 rounded-xl border border-border bg-muted/40 p-4">
      <p className="font-medium">Pagamento por Pix manual</p>
      {manual.pixKey ? (
        <div className="flex flex-col gap-2">
          <p className="text-sm text-muted-foreground">Chave Pix da Phzm</p>
          <p className="rounded-lg bg-muted px-4 py-3 font-mono text-sm break-all">
            {manual.pixKey}
          </p>
          <CopyButton value={manual.pixKey} label="Copiar chave Pix" />
        </div>
      ) : null}
      <p className="text-sm">
        Depois de pagar, envie o comprovante para {manual.contact ?? 'a equipe da Phzm'}; liberamos
        em até 1 dia útil.
      </p>
    </div>
  );
}

function PlanCards({
  view,
  plan,
  cycle,
  onPlan,
}: {
  view: SubscriptionView;
  plan: PlanKey;
  cycle: BillingCycle;
  onPlan: (plan: PlanKey) => void;
}) {
  return (
    <fieldset className="flex flex-col gap-3">
      <legend className="mb-1 text-base font-medium">Plano</legend>
      <p className="text-sm text-muted-foreground">
        Seu hotel tem {view.activeRooms} {view.activeRooms === 1 ? 'quarto' : 'quartos'}.
      </p>
      <div className="grid gap-3 sm:grid-cols-3">
        {view.plans?.map((p) => {
          const price = cycle === 'YEARLY' ? p.yearly : p.monthly;
          const recommended = p.key === view.recommendedPlan;
          return (
            <label
              key={p.key}
              className={cn(
                'relative flex min-h-11 cursor-pointer flex-col gap-1.5 rounded-xl border bg-card p-4 transition-colors has-[:checked]:border-primary has-[:checked]:bg-primary/5 has-[:focus-visible]:outline-3 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ring',
                plan === p.key ? 'border-primary' : 'border-border',
              )}
            >
              <input
                type="radio"
                name="plan"
                value={p.key}
                checked={plan === p.key}
                onChange={() => onPlan(p.key)}
                className="sr-only"
              />
              <span className="flex items-center justify-between gap-2">
                <span className="font-heading text-lg font-semibold">{p.label}</span>
                {plan === p.key ? (
                  <CircleCheck aria-hidden="true" className="size-5 text-primary" />
                ) : (
                  <CircleDashed aria-hidden="true" className="size-5 text-muted-foreground" />
                )}
              </span>
              <span className="text-sm text-muted-foreground">Até {p.rooms} quartos</span>
              <span className="text-xl font-semibold tabular-nums">
                {formatBRL(price)}
                <span className="text-sm font-normal text-muted-foreground">
                  {cycle === 'YEARLY' ? ' por ano' : ' por mês'}
                </span>
              </span>
              {recommended ? (
                <span className="w-fit rounded-full bg-secondary px-2.5 py-0.5 text-xs font-semibold text-secondary-foreground">
                  Recomendado para o seu hotel
                </span>
              ) : null}
            </label>
          );
        })}
      </div>
      {view.founderDiscount ? (
        <p className="text-sm font-medium text-primary">
          Preço de fundador: 50% de desconto já aplicado nos valores acima.
        </p>
      ) : null}
    </fieldset>
  );
}

function CycleToggle({
  cycle,
  onCycle,
}: {
  cycle: BillingCycle;
  onCycle: (c: BillingCycle) => void;
}) {
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="mb-1 text-base font-medium">Pagamento</legend>
      <div className="grid grid-cols-2 gap-2 sm:w-fit">
        {(['MONTHLY', 'YEARLY'] as const).map((c) => (
          <label
            key={c}
            className={cn(
              'flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-lg border px-4 text-[0.9375rem] font-medium has-[:focus-visible]:outline-3 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ring',
              cycle === c
                ? 'border-primary bg-primary text-primary-foreground'
                : 'border-border bg-card hover:bg-muted',
            )}
          >
            <input
              type="radio"
              name="billingCycle"
              value={c}
              checked={cycle === c}
              onChange={() => onCycle(c)}
              className="sr-only"
            />
            {CYCLE_LABEL[c]}
            {c === 'YEARLY' ? <span className="text-sm font-normal">(2 meses grátis)</span> : null}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function History({ rows, timezone }: { rows: ChargeView[]; timezone: string }) {
  if (rows.length === 0) return null;
  return (
    <section aria-labelledby="historico-titulo" className="flex flex-col gap-3">
      <h2 id="historico-titulo" className="text-xl font-semibold tracking-tight">
        Histórico de pagamentos
      </h2>
      <ul className="flex flex-col divide-y divide-border rounded-xl border border-border bg-card">
        {rows.map((row) => (
          <li
            key={row.id}
            className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-3 text-sm"
          >
            <span className="tabular-nums">
              {new Date(row.createdAt).toLocaleDateString('pt-BR', { timeZone: timezone })}
            </span>
            <span>
              {row.plan[0]}
              {row.plan.slice(1).toLowerCase()} · {CYCLE_LABEL[row.billingCycle].toLowerCase()}
            </span>
            <span className="font-medium tabular-nums">{formatBRL(row.amount)}</span>
            <span className="text-muted-foreground">
              {paymentMethodLabel(row.method)} · {paymentStatusLabel(row)}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function SubscriptionPanel({
  tenantSlug,
  view,
}: {
  tenantSlug: string;
  view: SubscriptionView;
}) {
  const router = useRouter();
  const pendingCharge = view.pending;
  // Com cartão ativo, a escolha começa no plano e no ciclo do cartão (trocar é uma ação à parte).
  const activeCard = view.card?.status && view.card.status !== 'CANCELLED' ? view.card : null;
  const [plan, setPlan] = useState<PlanKey>(
    pendingCharge?.plan ?? activeCard?.plan ?? view.recommendedPlan,
  );
  const [cycle, setCycle] = useState<BillingCycle>(
    pendingCharge?.billingCycle ?? activeCard?.cycle ?? view.billingCycle,
  );
  const [charge, setCharge] = useState<PixChargeView | null>(pendingCharge);
  const [error, setError] = useState<string | null>(null);
  const [busy, startTransition] = useTransition();

  // Enquanto o Pix está pendente, pergunta a cada 5 s (o servidor reconsulta o Mercado Pago).
  const chargeId = charge?.id;
  useEffect(() => {
    if (!chargeId) return;
    let active = true;
    async function check() {
      if (!active || document.visibilityState === 'hidden') return;
      try {
        const result = await getSubscriptionChargeStatusAction(tenantSlug, chargeId!);
        if (!active || !result.ok) return;
        if (result.status === 'APPROVED') {
          setCharge(null);
          toast.success('Pagamento confirmado. Obrigado!');
          router.refresh();
        } else if (result.status !== 'PENDING') {
          setCharge(null);
          setError('Este Pix venceu ou foi cancelado. Toque em "Gerar Pix" para criar outro.');
        }
      } catch {
        // Sem rede: tenta de novo no próximo ciclo.
      }
    }
    const timer = window.setInterval(check, POLL_MS);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [chargeId, tenantSlug, router]);

  function generate() {
    setError(null);
    startTransition(async () => {
      const result = await createSubscriptionChargeAction(tenantSlug, {
        plan,
        billingCycle: cycle,
      });
      if (result.ok) setCharge(result.charge);
      else setError(result.error);
    });
  }

  return (
    <div className="flex flex-col gap-8">
      <section
        aria-labelledby="situacao-titulo"
        className="flex flex-col gap-3 rounded-2xl border border-border bg-card p-5 sm:p-7"
      >
        <h2 id="situacao-titulo" className="text-sm font-medium text-muted-foreground">
          Situação da assinatura
        </h2>
        <StatusLine view={view} />
        {!view.canManage && view.card ? (
          <CardStatusLine card={view.card} timezone={view.timezone} />
        ) : null}
        {!view.canManage ? (
          <p className="text-sm text-muted-foreground">
            Só o dono do hotel escolhe o plano e paga a assinatura.
          </p>
        ) : null}
      </section>

      {view.canManage && view.plans ? (
        <section
          aria-labelledby="plano-titulo"
          className="flex flex-col gap-6 rounded-2xl border border-border bg-card p-5 sm:p-7"
        >
          <h2 id="plano-titulo" className="text-xl font-semibold tracking-tight">
            Escolher plano
          </h2>
          <CycleToggle cycle={cycle} onCycle={setCycle} />
          <PlanCards view={view} plan={plan} cycle={cycle} onPlan={setPlan} />

          {view.mode === 'manual' && view.manual ? <ManualPayment manual={view.manual} /> : null}

          {view.mode === 'automatic' && !view.hasDocument ? (
            <DocumentForm tenantSlug={tenantSlug} />
          ) : null}
          {view.mode === 'automatic' && view.hasDocument ? (
            <p className="text-sm text-muted-foreground">
              Documento do responsável: {view.documentType} salvo.
            </p>
          ) : null}

          {view.mode === 'automatic' && view.card ? (
            <CardPanel
              tenantSlug={tenantSlug}
              view={view}
              card={view.card}
              plan={plan}
              cycle={cycle}
            />
          ) : null}

          {error ? <FormAlert>{error}</FormAlert> : null}

          {view.mode === 'automatic' && view.pixHidden ? (
            <p data-testid="pix-hidden" className="flex items-start gap-2 text-sm font-medium">
              <CreditCard aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
              {view.card?.nextChargeRetrying
                ? `Cobrança automática no cartão. ${CARD_RETRYING_TEXT}`
                : `Cobrança automática no cartão. Próxima cobrança em ${cardDate(view.card?.nextChargeAt ?? null, view.timezone)}.`}
            </p>
          ) : null}

          {view.mode === 'automatic' && !view.pixHidden ? (
            <div className="flex flex-col gap-4">
              {view.pixCardWarning ? (
                <p
                  role="note"
                  data-testid="pix-card-warning"
                  className="flex items-start gap-2 rounded-xl border border-warning/40 bg-warning-soft p-4 text-sm font-medium text-warning-foreground dark:text-foreground"
                >
                  <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />O cartão
                  ainda pode ser cobrado pelo Mercado Pago. Se pagar por Pix, cancele a cobrança
                  automática para não pagar duas vezes.
                </p>
              ) : null}
              <Button
                type="button"
                size="lg"
                onClick={generate}
                disabled={busy || !view.hasDocument}
                className="w-full sm:w-fit"
              >
                {busy ? 'Gerando o Pix…' : 'Gerar Pix'}
              </Button>
              {!view.hasDocument ? (
                <p className="flex items-center gap-1.5 text-sm text-muted-foreground">
                  <CircleAlert aria-hidden="true" className="size-4 shrink-0" />
                  Salve o documento acima para gerar o Pix.
                </p>
              ) : null}
              {charge ? (
                <div className="flex flex-col gap-3" aria-live="polite">
                  <p className="font-medium">
                    Pague {formatBRL(charge.amount)} por Pix. Esta página confirma sozinha quando o
                    pagamento cair.
                  </p>
                  {charge.qrCode ? (
                    <PixQr
                      qrCode={charge.qrCode}
                      qrCodeBase64={charge.qrCodeBase64}
                      alt="QR code do Pix da assinatura"
                    />
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </section>
      ) : null}

      <History rows={view.history} timezone={view.timezone} />
    </div>
  );
}
