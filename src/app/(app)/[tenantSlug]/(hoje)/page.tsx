import { ArrowRight, ArrowUpRight, BedDouble, DoorOpen, LogIn } from 'lucide-react';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';
import { redirect } from 'next/navigation';

import { Button } from '@/components/ui/button';
import { todayIn, toDbDate } from '@/lib/dates';
import { getOnboarding } from '@/modules/onboarding/checklist';
import { arrivalsWhere, departuresWhere } from '@/modules/reservations/today';
import { trialDaysRemaining } from '@/modules/tenants/trial';
import { can } from '@/server/auth/permissions';
import { withTenant } from '@/server/db/tenant';
import { getTenantContext, hotelDisplayName } from '@/server/tenant-context';

import { TrialBadge } from '../_shell/trial-badge';

import { CalendarAlerts } from './calendar-alerts';
import { FnrhAlerts } from './fnrh-alerts';
import { MessageAlerts } from './message-alerts';
import { OnboardingCard } from './onboarding-card';

export async function generateMetadata({ params }: PageProps<'/[tenantSlug]'>): Promise<Metadata> {
  const { tenantSlug } = await params;
  const ctx = await getTenantContext(tenantSlug);
  return { title: { absolute: `Painel · Hoje · ${hotelDisplayName(ctx)}` } };
}

const TODAY_FORMAT = new Intl.DateTimeFormat('pt-BR', {
  weekday: 'long',
  day: 'numeric',
  month: 'long',
  timeZone: 'UTC',
});

export default async function TodayPage({ params }: PageProps<'/[tenantSlug]'>) {
  const { tenantSlug } = await params;
  const ctx = await getTenantContext(tenantSlug);
  // A Limpeza só usa a Governança: é para onde ela cai ao entrar.
  if (ctx.role === 'housekeeping') redirect(`/${tenantSlug}/governanca`);
  const { tenantId } = ctx;
  const onboarding = await getOnboarding(await headers(), tenantSlug);
  const days = trialDaysRemaining(ctx.tenant.trialEndsAt);
  const firstName = ctx.userName.split(' ')[0];
  const today = toDbDate(todayIn(ctx.tenant.timezone, new Date()));
  const [arrivals, departures, pendingRooms] = await withTenant(tenantId, (tx) =>
    Promise.all([
      tx.stay.count({ where: arrivalsWhere(tenantId, today) }),
      tx.stay.count({ where: departuresWhere(tenantId, today) }),
      tx.room.count({
        where: { tenantId, active: true, housekeepingStatus: { in: ['DIRTY', 'CLEANING'] } },
      }),
    ]),
  );
  const daySlots = [
    { label: 'Chegadas', icon: LogIn, count: arrivals, empty: 'Nenhuma prevista hoje' },
    { label: 'Saídas', icon: DoorOpen, count: departures, empty: 'Nenhuma prevista hoje' },
    {
      label: 'Quartos para arrumar',
      icon: BedDouble,
      count: pendingRooms,
      empty: 'Nenhum pendente',
    },
  ];

  return (
    <div className="flex flex-col gap-10">
      <header className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div className="flex flex-col gap-1.5">
          <p className="text-sm text-muted-foreground first-letter:uppercase">
            {TODAY_FORMAT.format(today)}
          </p>
          <h1 className="text-4xl font-semibold tracking-tight sm:text-5xl">Hoje</h1>
          {firstName ? (
            <p className="text-base text-muted-foreground">Bom te ver por aqui, {firstName}.</p>
          ) : null}
        </div>
        {ctx.tenant.status === 'TRIAL' ? (
          <TrialBadge
            days={days}
            chooseSlug={can(ctx.role, 'billing.manage') ? tenantSlug : undefined}
          />
        ) : null}
      </header>

      {onboarding.visible ? (
        <OnboardingCard tenantSlug={tenantSlug} onboarding={onboarding} />
      ) : null}

      <section aria-label="Indicadores do dia" className="grid gap-4 sm:grid-cols-3">
        {daySlots.map(({ label, icon: Icon, count, empty }) => (
          <article
            key={label}
            className="flex flex-col gap-3 rounded-2xl border border-border bg-card p-5 text-card-foreground"
          >
            <div className="flex flex-wrap items-center gap-3">
              <span className="grid size-10 shrink-0 place-items-center rounded-lg bg-secondary text-secondary-foreground">
                <Icon aria-hidden="true" className="size-5" strokeWidth={1.75} />
              </span>
              <h2 className="flex-1 font-heading text-lg font-semibold">{label}</h2>
            </div>
            {count > 0 ? (
              <p className="text-lg font-semibold tabular-nums">{count}</p>
            ) : (
              <p className="text-sm text-muted-foreground">{empty}</p>
            )}
          </article>
        ))}
      </section>

      {can(ctx.role, 'reservations.write') ? (
        <>
          <CalendarAlerts tenantSlug={tenantSlug} timezone={ctx.tenant.timezone} />
          <MessageAlerts tenantSlug={tenantSlug} timezone={ctx.tenant.timezone} />
          <FnrhAlerts tenantSlug={tenantSlug} role={ctx.role} />
        </>
      ) : null}

      <section
        aria-labelledby="comeco-titulo"
        className="flex flex-col gap-4 rounded-2xl border border-dashed border-input/60 bg-card/60 px-5 py-6 sm:px-7"
      >
        <h2 id="comeco-titulo" className="text-2xl font-semibold tracking-tight">
          Acessos rápidos
        </h2>
        <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap">
          {can(ctx.role, 'members.manage') ? (
            <Button asChild>
              <Link href={`/${tenantSlug}/equipe`}>
                Convidar a equipe
                <ArrowRight aria-hidden="true" data-icon="inline-end" />
              </Link>
            </Button>
          ) : null}
          <Button asChild variant="outline">
            <a href={`/reservar/${tenantSlug}`} target="_blank" rel="noopener noreferrer">
              Ver vitrine pública
              <ArrowUpRight aria-hidden="true" data-icon="inline-end" />
            </a>
          </Button>
        </div>
      </section>
    </div>
  );
}
