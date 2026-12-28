import { ArrowRight, ChevronDown, Plus, Tag } from 'lucide-react';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';
import { forbidden } from 'next/navigation';
import { z } from 'zod';

import { redirectIfTermsPending } from '@/app/(app)/[tenantSlug]/_lib/terms-gate';
import { Button } from '@/components/ui/button';
import { formatBRL } from '@/lib/money';
import { cn } from '@/lib/utils';
import { listInventory } from '@/modules/inventory/inventory';
import { getRatePreview, previewMonth } from '@/modules/rates/preview';
import {
  CANCELLATION_TEMPLATES,
  listHolidays,
  listPriceRules,
  listRatePlans,
} from '@/modules/rates/rates';
import { can } from '@/server/auth/permissions';
import { getTenantContext, hotelDisplayName } from '@/server/tenant-context';

import { formatDay, HolidaysSection } from './holidays-section';
import { RULE_KIND_LABELS, WEEKDAY_LABELS, policyLabel } from './labels';
import { RatePlanForm } from './plan-forms';
import { RatePreview } from './rate-preview';
import { DeletePriceRuleForm, NewPriceRuleForm } from './rule-forms';

export async function generateMetadata({
  params,
}: PageProps<'/[tenantSlug]/tarifas'>): Promise<Metadata> {
  const { tenantSlug } = await params;
  const ctx = await getTenantContext(tenantSlug);
  return { title: `Tarifas · ${hotelDisplayName(ctx)}` };
}

/** Parâmetros da URL: inválidos são ignorados (cai no primeiro tipo e no mês de hoje). */
const searchSchema = z.object({
  tipo: z.uuid().optional().catch(undefined),
  mes: previewMonth.optional().catch(undefined),
});

type Rule = Awaited<ReturnType<typeof listPriceRules>>[number];

function ruleDetails(rule: Rule): string[] {
  const parts: string[] = [];
  if (rule.amount !== null) parts.push(`${formatBRL(rule.amount)} por noite`);
  else if (rule.pctAdjust !== null) {
    parts.push(`${rule.pctAdjust > 0 ? '+' : ''}${rule.pctAdjust}% sobre a base`);
  }
  if (rule.kind === 'WEEKEND') {
    parts.push(rule.weekdays.map((d) => WEEKDAY_LABELS[d]?.toLowerCase()).join(', '));
  }
  if (rule.startDate && rule.endDate) {
    parts.push(`de ${formatDay(rule.startDate)} a ${formatDay(rule.endDate)}`);
  } else if (rule.startDate) parts.push(`a partir de ${formatDay(rule.startDate)}`);
  else if (rule.endDate) parts.push(`até ${formatDay(rule.endDate)}`);
  if (rule.minStay && rule.minStay > 1) parts.push(`mínimo de ${rule.minStay} noites`);
  return parts;
}

const POLICY_OPTIONS = Object.values(CANCELLATION_TEMPLATES).map((p) => ({
  value: p.kind,
  label: policyLabel(p),
}));

const summaryClass =
  'flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-lg text-[0.9375rem] font-medium text-primary [&::-webkit-details-marker]:hidden';

export default async function RatesPage({
  params,
  searchParams,
}: PageProps<'/[tenantSlug]/tarifas'>) {
  const { tenantSlug } = await params;
  const ctx = await getTenantContext(tenantSlug);
  await redirectIfTermsPending(ctx);
  if (!can(ctx.role, 'settings.manage')) forbidden();
  const requestHeaders = await headers();
  const search = searchSchema.parse(await searchParams);

  const types = await listInventory(requestHeaders, tenantSlug);
  const selected = types.find((t) => t.id === search.tipo) ?? types[0];

  const header = (
    <header className="flex flex-col gap-1.5">
      <h1 className="text-4xl font-semibold tracking-tight sm:text-5xl">Tarifas</h1>
      <p className="text-base text-muted-foreground">
        Regras de preço, planos e feriados de cada tipo de quarto, com a prévia do mês.
      </p>
    </header>
  );

  if (!selected) {
    return (
      <div className="flex flex-col gap-10">
        {header}
        <section className="flex flex-col gap-4 rounded-2xl border border-dashed border-input/60 px-5 py-8 sm:px-8">
          <h2 className="text-2xl font-semibold tracking-tight">Primeiro, os quartos</h2>
          <p className="max-w-xl text-base leading-relaxed text-muted-foreground">
            As tarifas partem da diária base de cada tipo de quarto. Cadastre um tipo para ver a
            prévia dos preços aqui.
          </p>
          <Button asChild className="w-full sm:w-fit">
            <Link href={`/${tenantSlug}/quartos`}>
              Cadastrar quartos
              <ArrowRight aria-hidden="true" data-icon="inline-end" />
            </Link>
          </Button>
        </section>
      </div>
    );
  }

  const [preview, rules, plans, holidays] = await Promise.all([
    getRatePreview(requestHeaders, tenantSlug, { roomTypeId: selected.id, month: search.mes }),
    listPriceRules(requestHeaders, tenantSlug, selected.id),
    listRatePlans(requestHeaders, tenantSlug, selected.id),
    listHolidays(requestHeaders, tenantSlug),
  ]);
  const hrefFor = (month: string) => `/${tenantSlug}/tarifas?tipo=${selected.id}&mes=${month}`;

  return (
    <div className="flex flex-col gap-10">
      {header}

      {types.length > 1 ? (
        <nav aria-label="Tipo de quarto" className="-mt-4">
          <ul className="flex flex-wrap gap-2">
            {types.map((t) => {
              const active = t.id === selected.id;
              return (
                <li key={t.id}>
                  <Link
                    href={`/${tenantSlug}/tarifas?tipo=${t.id}&mes=${preview.month}`}
                    aria-current={active ? 'page' : undefined}
                    className={cn(
                      'inline-flex min-h-11 items-center rounded-full border px-4 text-[0.9375rem] transition-colors',
                      active
                        ? 'border-primary bg-primary/10 font-semibold text-primary'
                        : 'border-border hover:bg-muted',
                    )}
                  >
                    {t.name}
                  </Link>
                </li>
              );
            })}
          </ul>
        </nav>
      ) : null}

      <RatePreview preview={preview} typeName={selected.name} hrefFor={hrefFor} />

      <section
        aria-labelledby="regras-titulo"
        className="flex flex-col gap-6 rounded-2xl border border-border bg-card p-5 sm:p-7"
      >
        <div className="flex flex-col gap-1">
          <h2 id="regras-titulo" className="text-2xl font-semibold tracking-tight">
            Regras de preço
          </h2>
          <p className="text-sm text-muted-foreground">
            Diária base de {selected.name}: {formatBRL(selected.basePrice)}. Quando duas regras
            valem na mesma noite, vence data específica, depois feriado, temporada e fim de semana.
          </p>
        </div>
        {rules.length === 0 ? (
          <p className="flex items-center gap-2.5 text-sm text-muted-foreground">
            <Tag aria-hidden="true" className="size-5 shrink-0" strokeWidth={1.75} />
            Nenhuma regra ainda: todas as noites saem pela diária base.
          </p>
        ) : (
          <ul
            aria-label="Regras de preço"
            className="divide-y divide-border border-y border-border"
          >
            {rules.map((rule) => (
              <li
                key={rule.id}
                className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2.5"
              >
                <div className="flex min-w-0 flex-col gap-0.5">
                  <p className="flex flex-wrap items-baseline gap-x-2.5">
                    <span className="font-medium">{rule.name}</span>
                    {rule.name === RULE_KIND_LABELS[rule.kind] ? null : (
                      <span className="text-sm text-muted-foreground">
                        {RULE_KIND_LABELS[rule.kind]}
                      </span>
                    )}
                  </p>
                  <p className="text-sm text-muted-foreground tabular-nums">
                    {ruleDetails(rule).join('; ')}
                  </p>
                </div>
                <DeletePriceRuleForm tenantSlug={tenantSlug} ruleId={rule.id} name={rule.name} />
              </li>
            ))}
          </ul>
        )}
        <div className="flex flex-col gap-4 border-t border-border pt-6">
          <h3 className="font-sans text-base font-semibold">Nova regra</h3>
          <NewPriceRuleForm tenantSlug={tenantSlug} roomTypeId={selected.id} />
        </div>
      </section>

      <section
        aria-labelledby="planos-titulo"
        className="flex flex-col gap-6 rounded-2xl border border-border bg-card p-5 sm:p-7"
      >
        <div className="flex flex-col gap-1">
          <h2 id="planos-titulo" className="text-2xl font-semibold tracking-tight">
            Planos tarifários
          </h2>
          <p className="text-sm text-muted-foreground">
            Cada plano aplica um desconto e uma política de cancelamento sobre os preços acima.
          </p>
        </div>
        <ul
          aria-label="Planos tarifários"
          className="divide-y divide-border border-y border-border"
        >
          {plans.map((plan) => (
            <li key={plan.id}>
              <details className="group">
                <summary className="flex min-h-14 cursor-pointer list-none items-center gap-3 py-2 [&::-webkit-details-marker]:hidden">
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="flex flex-wrap items-baseline gap-x-2.5">
                      <span className="font-medium">{plan.name}</span>
                      {plan.active ? null : (
                        <span className="text-sm text-muted-foreground">(inativo)</span>
                      )}
                    </span>
                    <span className="text-sm text-muted-foreground tabular-nums">
                      {plan.discountPct > 0 ? `${plan.discountPct}% de desconto; ` : ''}
                      {policyLabel(plan.cancellationPolicy)}
                    </span>
                  </span>
                  <span className="inline-flex items-center gap-1.5 text-sm font-medium text-primary">
                    Editar
                    <ChevronDown
                      aria-hidden="true"
                      className="size-4 transition-transform group-open:rotate-180 motion-reduce:transition-none"
                    />
                  </span>
                </summary>
                <div className="pt-2 pb-6">
                  <RatePlanForm
                    tenantSlug={tenantSlug}
                    roomTypeId={selected.id}
                    policyOptions={POLICY_OPTIONS}
                    label={`Editar plano ${plan.name}`}
                    initial={{
                      id: plan.id,
                      name: plan.name,
                      discountPct: plan.discountPct,
                      policyKind: plan.cancellationPolicy.kind,
                      active: plan.active,
                      publicVisible: plan.publicVisible,
                    }}
                  />
                </div>
              </details>
            </li>
          ))}
        </ul>
        <details className="group">
          <summary className={summaryClass}>
            <Plus aria-hidden="true" className="size-4" strokeWidth={2} />
            Novo plano
            <ChevronDown
              aria-hidden="true"
              className="size-4 transition-transform group-open:rotate-180 motion-reduce:transition-none"
            />
          </summary>
          <div className="pt-4">
            <RatePlanForm
              tenantSlug={tenantSlug}
              roomTypeId={selected.id}
              policyOptions={POLICY_OPTIONS}
              label="Novo plano tarifário"
            />
          </div>
        </details>
      </section>

      <HolidaysSection
        tenantSlug={tenantSlug}
        year={Number(preview.month.slice(0, 4))}
        local={holidays}
      />
    </div>
  );
}
