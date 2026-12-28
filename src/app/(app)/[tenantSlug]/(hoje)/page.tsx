import { ArrowRight, ArrowUpRight, BedDouble, DoorOpen, LogIn } from 'lucide-react';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';
import { redirect } from 'next/navigation';

import { redirectIfTermsPending } from '@/app/(app)/[tenantSlug]/_lib/terms-gate';
import { Button } from '@/components/ui/button';
import { toDbDate } from '@/lib/dates';
import { getOnboarding } from '@/modules/onboarding/checklist';
import { loadToday, type TodayMovement } from '@/modules/reservations/today';
import { trialDaysRemaining } from '@/modules/tenants/trial';
import { can } from '@/server/auth/permissions';
import { getTenantContext, hotelDisplayName } from '@/server/tenant-context';

import { TrialBadge } from '../_shell/trial-badge';

import { CalendarAlerts } from './calendar-alerts';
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
  await redirectIfTermsPending(ctx);
  // A Limpeza só usa a Governança: é para onde ela cai ao entrar.
  if (ctx.role === 'housekeeping') redirect(`/${tenantSlug}/governanca`);
  const onboarding = await getOnboarding(await headers(), tenantSlug);
  const days = trialDaysRemaining(ctx.tenant.trialEndsAt);
  const firstName = ctx.userName.split(' ')[0];
  const { today, arrivals, departures, pendingRooms, inHouse, adults, children } = await loadToday(
    await headers(),
    tenantSlug,
    new Date(),
  );

  return (
    <div className="flex flex-col gap-10">
      <header className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div className="flex flex-col gap-1.5">
          <p className="text-sm text-muted-foreground first-letter:uppercase">
            {TODAY_FORMAT.format(toDbDate(today))}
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
        <MovementCard title="Chegadas" icon={LogIn} items={arrivals} tenantSlug={tenantSlug} />
        <MovementCard title="Saídas" icon={DoorOpen} items={departures} tenantSlug={tenantSlug} />
        <Link
          href={`/${tenantSlug}/governanca`}
          className="flex flex-col gap-3 rounded-2xl border border-border bg-card p-5 hover:bg-muted"
        >
          <h2 className="flex items-center gap-3 font-heading text-lg font-semibold">
            <BedDouble aria-hidden="true" className="size-5" /> Quartos para arrumar
            <ArrowRight aria-hidden="true" className="ml-auto size-4" />
          </h2>
          <p className="text-lg font-semibold tabular-nums">{pendingRooms || 'Nenhum pendente'}</p>
        </Link>
      </section>

      <section
        aria-labelledby="na-casa"
        className="flex flex-col gap-4 rounded-2xl border border-border bg-card p-5"
      >
        <h2 id="na-casa" className="text-2xl font-semibold">
          Na casa hoje
        </h2>
        <p className="text-muted-foreground">Lista de café da manhã</p>
        <p className="font-medium tabular-nums">
          {inHouse.length} quartos ocupados · {adults} adultos · {children} crianças
        </p>
        <ul className="divide-y divide-border">
          {inHouse.map((room) => (
            <li key={`${room.code}-${room.roomName}`}>
              <Link
                href={`/${tenantSlug}/reservas/${room.code}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg px-2 py-3 hover:bg-muted"
              >
                <span>
                  Quarto {room.roomName} · {room.guestName}
                </span>
                <span className="text-sm text-muted-foreground">
                  {room.adults} adultos · {room.children} crianças
                </span>
              </Link>
            </li>
          ))}
        </ul>
      </section>

      {can(ctx.role, 'reservations.write') ? (
        <CalendarAlerts tenantSlug={tenantSlug} timezone={ctx.tenant.timezone} />
      ) : null}

      <section
        aria-labelledby="comeco-titulo"
        className="flex flex-col gap-4 rounded-2xl border border-dashed border-input/60 bg-card/60 px-5 py-6 sm:px-7"
      >
        <h2 id="comeco-titulo" className="text-2xl font-semibold tracking-tight">
          Acessos rápidos
        </h2>
        <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap">
          <Button asChild>
            <Link href={`/${tenantSlug}/reservas/nova`}>Nova reserva</Link>
          </Button>
          <Button asChild variant="outline">
            <Link href={`/${tenantSlug}/mapa`}>Abrir mapa</Link>
          </Button>
          <Button asChild variant="outline">
            <Link href={`/${tenantSlug}/governanca`}>Governança</Link>
          </Button>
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

function MovementCard({
  title,
  icon: Icon,
  items,
  tenantSlug,
}: {
  title: string;
  icon: typeof LogIn;
  items: TodayMovement[];
  tenantSlug: string;
}) {
  return (
    <article className="flex min-w-0 flex-col gap-3 rounded-2xl border border-border bg-card p-5">
      <h2 className="flex items-center gap-3 font-heading text-lg font-semibold">
        <Icon aria-hidden="true" className="size-5" /> {title} ({items.length})
      </h2>
      {items.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nenhuma prevista hoje</p>
      ) : (
        <ul className="divide-y divide-border">
          {items.map((m) => (
            <li key={`${m.code}-${m.roomName}`}>
              <Link
                href={`/${tenantSlug}/reservas/${m.code}`}
                className="flex min-h-11 flex-col justify-center rounded-lg px-2 py-2 hover:bg-muted"
              >
                <span className="font-medium">{m.guestName}</span>
                <span className="text-sm text-muted-foreground">
                  Quarto {m.roomName} · {m.code}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </article>
  );
}
