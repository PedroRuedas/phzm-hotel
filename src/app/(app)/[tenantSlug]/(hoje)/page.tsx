import { ArrowRight, BedDouble, DoorOpen, LogIn } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';

import { Button } from '@/components/ui/button';
import { trialDaysRemaining } from '@/modules/tenants/trial';
import { can } from '@/server/auth/permissions';
import { getTenantContext, hotelDisplayName } from '@/server/tenant-context';

import { TrialBadge } from '../_shell/trial-badge';

export async function generateMetadata({ params }: PageProps<'/[tenantSlug]'>): Promise<Metadata> {
  const { tenantSlug } = await params;
  const ctx = await getTenantContext(tenantSlug);
  return { title: `Hoje · ${hotelDisplayName(ctx)}` };
}

const TODAY_FORMAT = new Intl.DateTimeFormat('pt-BR', {
  weekday: 'long',
  day: 'numeric',
  month: 'long',
  timeZone: 'America/Sao_Paulo',
});

const DAY_SLOTS = [
  { label: 'Chegadas', icon: LogIn },
  { label: 'Saídas', icon: DoorOpen },
  { label: 'Quartos para arrumar', icon: BedDouble },
] as const;

export default async function TodayPage({ params }: PageProps<'/[tenantSlug]'>) {
  const { tenantSlug } = await params;
  const ctx = await getTenantContext(tenantSlug);
  const days = trialDaysRemaining(ctx.tenant.trialEndsAt);
  const firstName = ctx.userName.split(' ')[0];

  return (
    <div className="flex flex-col gap-10">
      <header className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div className="flex flex-col gap-1.5">
          <p className="text-sm text-muted-foreground first-letter:uppercase">
            {TODAY_FORMAT.format(new Date())}
          </p>
          <h1 className="text-4xl font-semibold tracking-tight sm:text-5xl">Hoje</h1>
          {firstName ? (
            <p className="text-base text-muted-foreground">Bom te ver por aqui, {firstName}.</p>
          ) : null}
        </div>
        {ctx.tenant.status === 'TRIAL' ? <TrialBadge days={days} /> : null}
      </header>

      <section
        aria-labelledby="comeco-titulo"
        className="flex flex-col gap-5 rounded-2xl border border-dashed border-input/60 bg-card/60 px-5 py-8 sm:px-10 sm:py-10"
      >
        <div className="flex max-w-xl flex-col gap-2">
          <h2 id="comeco-titulo" className="text-2xl font-semibold tracking-tight">
            O dia está tranquilo por aqui
          </h2>
          <p className="text-base leading-relaxed text-muted-foreground">
            Quando as reservas entrarem no sistema, as chegadas, as saídas e os quartos para arrumar
            do dia aparecem nesta tela.
          </p>
        </div>
        <ul className="flex flex-col gap-2.5 sm:flex-row sm:gap-6">
          {DAY_SLOTS.map(({ label, icon: Icon }) => (
            <li key={label} className="flex items-center gap-2.5 text-sm font-medium">
              <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-secondary">
                <Icon aria-hidden="true" className="size-[1.125rem]" strokeWidth={1.75} />
              </span>
              {label}
            </li>
          ))}
        </ul>
        {can(ctx.role, 'members.manage') ? (
          <Button asChild variant="default" className="w-full sm:w-fit">
            <Link href={`/${tenantSlug}/equipe`}>
              Convidar a equipe
              <ArrowRight aria-hidden="true" data-icon="inline-end" />
            </Link>
          </Button>
        ) : null}
      </section>
    </div>
  );
}
