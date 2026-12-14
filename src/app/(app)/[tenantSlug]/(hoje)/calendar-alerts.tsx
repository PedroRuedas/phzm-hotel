import { RefreshCwOff, TriangleAlert, UserX } from 'lucide-react';
import { headers } from 'next/headers';
import Link from 'next/link';

import type { IcalChannel } from '@/generated/prisma/enums';
import { todayIn, toDbDate, type LocalDate } from '@/lib/dates';
import { getCalendarAlerts } from '@/modules/ical/alerts';
import { getNoShowSuggestions } from '@/modules/reservations/no-show-suggestions';

const CHANNEL_LABEL: Record<IcalChannel, string> = {
  BOOKING: 'Booking',
  AIRBNB: 'Airbnb',
  OTHER: 'outro canal',
};

const DAY = new Intl.DateTimeFormat('pt-BR', { day: 'numeric', timeZone: 'UTC' });
const DAY_MONTH = new Intl.DateTimeFormat('pt-BR', {
  day: 'numeric',
  month: 'short',
  timeZone: 'UTC',
});

/** "10 a 13 de jan." ou "28 de jan. a 2 de fev.". */
function range(start: LocalDate, end: LocalDate): string {
  const a = toDbDate(start);
  const b = toDbDate(end);
  const sameMonth = start.slice(0, 7) === end.slice(0, 7);
  return `${sameMonth ? DAY.format(a) : DAY_MONTH.format(a)} a ${DAY_MONTH.format(b)}`;
}

/** "14:05" se foi hoje (no fuso do hotel); "13/12 às 14:05" se antes. */
function since(at: Date, timezone: string, now: Date): string {
  const time = new Intl.DateTimeFormat('pt-BR', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: timezone,
  }).format(at);
  if (todayIn(timezone, at) === todayIn(timezone, now)) return time;
  const date = new Intl.DateTimeFormat('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    timeZone: timezone,
  }).format(at);
  return `${date} às ${time}`;
}

const CARD = 'flex flex-col gap-3 rounded-2xl border bg-card p-5 text-card-foreground';
const LINK =
  'inline-flex min-h-11 items-center rounded-md underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-ring';

/**
 * Alertas da tela "Hoje" (exige `reservations.write`; quem chama confere): conflitos dos
 * calendários externos, calendários parados e possíveis não comparecimentos. Sem nada a
 * avisar, não ocupa espaço.
 */
export async function CalendarAlerts({
  tenantSlug,
  timezone,
}: {
  tenantSlug: string;
  timezone: string;
}) {
  const h = await headers();
  const now = new Date();
  const [{ conflicts, stale }, noShows] = await Promise.all([
    getCalendarAlerts(h, tenantSlug, { now: () => now }),
    getNoShowSuggestions(h, tenantSlug, { now: () => now }),
  ]);
  if (conflicts.length === 0 && stale.length === 0 && noShows.length === 0) return null;

  return (
    <section aria-label="Avisos" className="grid gap-4 lg:grid-cols-2">
      {conflicts.length > 0 ? (
        <article aria-labelledby="conflitos-titulo" className={`${CARD} border-destructive/40`}>
          <h2
            id="conflitos-titulo"
            className="flex items-center gap-2 font-heading text-lg font-semibold"
          >
            <TriangleAlert aria-hidden="true" className="size-5 text-destructive" />
            Conflitos de calendário ({conflicts.length})
          </h2>
          <p className="text-sm text-muted-foreground">
            Um canal vendeu noites que já estão ocupadas aqui. Nada foi alterado nas reservas:
            confira e ajuste no canal ou na reserva.
          </p>
          <ul className="flex flex-col">
            {conflicts.map((c) => {
              const text = `Quarto ${c.roomName} · ${CHANNEL_LABEL[c.channel]} · ${range(c.startDate, c.endDate)}`;
              return (
                <li key={c.id} className="text-sm">
                  {c.reservationCode ? (
                    <Link className={LINK} href={`/${tenantSlug}/reservas/${c.reservationCode}`}>
                      {text} · choca com a reserva {c.reservationCode}
                    </Link>
                  ) : (
                    <Link className={LINK} href={`/${tenantSlug}/quartos/${c.roomId}/calendarios`}>
                      {text} · quarto indisponível
                    </Link>
                  )}
                </li>
              );
            })}
          </ul>
        </article>
      ) : null}

      {stale.length > 0 ? (
        <article aria-labelledby="parados-titulo" className={`${CARD} border-border`}>
          <h2
            id="parados-titulo"
            className="flex items-center gap-2 font-heading text-lg font-semibold"
          >
            <RefreshCwOff aria-hidden="true" className="size-5" />
            Calendários desatualizados ({stale.length})
          </h2>
          <ul className="flex flex-col">
            {stale.map((s) => (
              <li key={s.feedId} className="text-sm">
                <Link className={LINK} href={`/${tenantSlug}/quartos/${s.roomId}/calendarios`}>
                  Calendário do {CHANNEL_LABEL[s.channel]} do quarto {s.roomName}{' '}
                  {s.lastSuccessAt
                    ? `sem sincronizar desde ${since(s.lastSuccessAt, timezone, now)}`
                    : 'ainda não sincronizou'}
                </Link>
              </li>
            ))}
          </ul>
        </article>
      ) : null}

      {noShows.length > 0 ? (
        <article aria-labelledby="no-show-titulo" className={`${CARD} border-border`}>
          <h2
            id="no-show-titulo"
            className="flex items-center gap-2 font-heading text-lg font-semibold"
          >
            <UserX aria-hidden="true" className="size-5" />
            Possível não comparecimento ({noShows.length})
          </h2>
          <p className="text-sm text-muted-foreground">
            Chegada prevista para hoje, sem check-in, e já passou do horário de corte.
          </p>
          <ul className="flex flex-col">
            {noShows.map((r) => (
              <li key={r.reservationId} className="text-sm">
                <Link className={LINK} href={`/${tenantSlug}/reservas/${r.code}`}>
                  {r.guestName} · reserva {r.code}
                </Link>
              </li>
            ))}
          </ul>
        </article>
      ) : null}
    </section>
  );
}
