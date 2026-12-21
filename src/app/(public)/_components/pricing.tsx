'use client';

import Link from 'next/link';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import { PLANS, type BillingCycle, type PlanKey } from '@/modules/billing/plans';
import { priceLabel } from '@/modules/billing/price-format';
import { cn } from 'cn';

const PLAN_KEYS = Object.keys(PLANS) as PlanKey[];

const CYCLES: readonly { value: BillingCycle; label: string }[] = [
  { value: 'MONTHLY', label: 'Mensal' },
  { value: 'YEARLY', label: 'Anual (2 meses grátis)' },
];

/** Cartões de preço com o alternador mensal/anual. Único trecho client da landing. */
export function Pricing() {
  const [cycle, setCycle] = useState<BillingCycle>('MONTHLY');

  return (
    <div className="flex flex-col gap-8">
      <div
        role="group"
        aria-label="Periodicidade da cobrança"
        className="flex w-full flex-col gap-1 rounded-xl border border-border bg-card p-1 sm:w-fit sm:flex-row"
      >
        {CYCLES.map(({ value, label }) => (
          <button
            key={value}
            type="button"
            aria-pressed={cycle === value}
            onClick={() => setCycle(value)}
            className={cn(
              'min-h-11 rounded-lg px-4 text-sm font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
              cycle === value
                ? 'bg-primary text-primary-foreground'
                : 'text-muted-foreground hover:bg-secondary',
            )}
          >
            {label}
          </button>
        ))}
      </div>

      <ul className="grid gap-4 md:grid-cols-3">
        {PLAN_KEYS.map((key) => (
          <li
            key={key}
            className="flex flex-col gap-4 rounded-2xl border border-border bg-card p-6"
          >
            <h3 className="font-sans text-lg font-semibold">{PLANS[key].label}</h3>
            <p className="text-3xl font-semibold tracking-tight">{priceLabel(key, cycle)}</p>
            <p className="text-base text-muted-foreground">Até {PLANS[key].rooms} quartos</p>
            <Button asChild className="mt-auto">
              <Link href="/cadastro">Começar teste grátis de 30 dias</Link>
            </Button>
          </li>
        ))}
      </ul>

      <p className="text-sm text-muted-foreground">
        Preço de fundador: 50% de desconto vitalício para os 10 primeiros hotéis.
      </p>
    </div>
  );
}
