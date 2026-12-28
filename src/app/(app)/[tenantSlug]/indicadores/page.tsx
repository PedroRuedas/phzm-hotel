import { DoorOpen, Download, LogIn } from 'lucide-react';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';
import { forbidden } from 'next/navigation';

import { redirectIfTermsPending } from '@/app/(app)/[tenantSlug]/_lib/terms-gate';
import { addDays, type LocalDate, todayIn } from '@/lib/dates';
import { formatBRL } from '@/lib/money';
import { computeKpis, resolvePeriod } from '@/modules/dashboard/kpis';
import { loadKpiDataset, loadTodayMovements, type TodayMovement } from '@/modules/dashboard/load';
import { can } from '@/server/auth/permissions';
import { getTenantContext, hotelDisplayName } from '@/server/tenant-context';
import { Button } from '@/components/ui/button';

import { CHANNEL, dayLabel, shortDate } from '../mapa/labels';

import { PAYMENT_METHODS } from '../reservas/_lib/labels';

import { PeriodPicker } from './period-picker';

export async function generateMetadata({
  params,
}: PageProps<'/[tenantSlug]/indicadores'>): Promise<Metadata> {
  const { tenantSlug } = await params;
  const ctx = await getTenantContext(tenantSlug);
  return { title: `Indicadores · ${hotelDisplayName(ctx)}` };
}

const PERCENT = new Intl.NumberFormat('pt-BR', { style: 'percent', maximumFractionDigits: 1 });
const COUNT = new Intl.NumberFormat('pt-BR');

function fullDate(d: LocalDate): string {
  return `${shortDate(d)}/${d.slice(0, 4)}`;
}

function nights(n: number): string {
  return `${COUNT.format(n)} ${n === 1 ? 'noite' : 'noites'}`;
}

export default async function IndicadoresPage({
  params,
  searchParams,
}: PageProps<'/[tenantSlug]/indicadores'>) {
  const { tenantSlug } = await params;
  const ctx = await getTenantContext(tenantSlug);
  await redirectIfTermsPending(ctx);
  if (!can(ctx.role, 'finance.view')) forbidden();

  const now = new Date();
  const today = todayIn(ctx.tenant.timezone, now);
  const period = resolvePeriod(await searchParams, today);
  const requestHeaders = await headers();
  const dataset = await loadKpiDataset(requestHeaders, tenantSlug, period, now);
  const movements = await loadTodayMovements(requestHeaders, tenantSlug, now);
  const k = computeKpis(dataset);
  const basePath = `/${tenantSlug}/indicadores`;
  const last = addDays(period.to, -1);
  const periodText =
    period.from === last ? fullDate(period.from) : `${fullDate(period.from)} a ${fullDate(last)}`;

  const cards = [
    {
      label: 'Ocupação',
      value: PERCENT.format(k.occupancy),
      hint: `${nights(k.soldNights + k.externalNights)} ocupadas de ${COUNT.format(k.availableNights)} disponíveis`,
    },
    {
      label: 'Diária média (ADR)',
      value: formatBRL(k.adr),
      hint: `Receita de diárias ÷ ${nights(k.soldNights)} vendidas`,
    },
    {
      label: 'RevPAR',
      value: formatBRL(k.revpar),
      hint: 'Receita de diárias ÷ noites disponíveis',
    },
    {
      label: 'Diárias',
      value: formatBRL(k.roomsRevenue),
      hint: 'Noites do período, inclusive as cobradas e não usadas',
    },
    {
      label: 'Consumos',
      value: formatBRL(k.extrasRevenue),
      hint: 'Lançados na conta no período (sem os estornados)',
    },
    {
      label: 'Faturamento de caixa',
      value: formatBRL(k.cashIn),
      hint: 'Pagamentos aprovados no período, menos devoluções',
    },
  ];

  return (
    <div className="flex flex-col gap-10">
      <header className="flex flex-col gap-1.5">
        <h1 className="text-4xl font-semibold tracking-tight sm:text-5xl">Indicadores</h1>
        <p className="text-base text-muted-foreground">
          Como o hotel foi em <span className="tabular-nums">{periodText}</span>.
        </p>
      </header>

      <div className="flex flex-wrap items-end justify-between gap-3">
        <PeriodPicker basePath={basePath} period={period} />
        <Button asChild variant="outline">
          <a href={`${basePath}/exportar?de=${period.from}&ate=${last}`}>
            <Download aria-hidden="true" /> Exportar CSV
          </a>
        </Button>
      </div>

      <section aria-label="Números do período" className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {cards.map((card) => (
          <article
            key={card.label}
            className="flex min-w-0 flex-col gap-1.5 rounded-2xl border border-border bg-card p-5 text-card-foreground"
          >
            <h2 className="text-sm font-medium text-muted-foreground">{card.label}</h2>
            <p className="text-3xl font-semibold tracking-tight tabular-nums">{card.value}</p>
            <p className="text-sm text-muted-foreground">{card.hint}</p>
          </article>
        ))}
      </section>

      <section aria-labelledby="caixa-meios" className="flex flex-col gap-4">
        <h2 id="caixa-meios" className="text-2xl font-semibold tracking-tight">
          Caixa por meio de pagamento
        </h2>
        <p className="text-sm text-muted-foreground">
          Valores líquidos de estornos aprovados no período.
        </p>
        <table className="w-full text-left text-sm">
          <thead className="text-muted-foreground">
            <tr className="border-b border-border">
              <th scope="col" className="py-2 pr-3 font-medium">
                Meio
              </th>
              <th scope="col" className="py-2 pr-3 text-right font-medium">
                Recebimentos
              </th>
              <th scope="col" className="py-2 text-right font-medium">
                Total líquido
              </th>
            </tr>
          </thead>
          <tbody>
            {k.cashByMethod.map((row) => (
              <tr key={row.method} className="border-b border-border/60">
                <th scope="row" className="py-3 pr-3 font-medium">
                  {PAYMENT_METHODS[row.method]}
                </th>
                <td className="py-3 pr-3 text-right tabular-nums">{row.count}</td>
                <td className="py-3 text-right tabular-nums">{formatBRL(row.total)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="font-semibold">
              <th scope="row" className="py-3">
                Total
              </th>
              <td className="text-right pr-3">
                {k.cashByMethod.reduce((sum, row) => sum + row.count, 0)}
              </td>
              <td className="text-right">{formatBRL(k.cashIn)}</td>
            </tr>
          </tfoot>
        </table>
      </section>

      <section aria-labelledby="noites-titulo" className="flex flex-col gap-4">
        <h2 id="noites-titulo" className="text-2xl font-semibold tracking-tight">
          Noites
        </h2>
        <dl className="grid gap-3 sm:grid-cols-3">
          {[
            { label: 'Vendidas', value: k.soldNights },
            { label: 'Disponíveis', value: k.availableNights },
            { label: 'Canais externos (sem receita conhecida)', value: k.externalNights },
          ].map((item) => (
            <div
              key={item.label}
              className="flex flex-col gap-1 rounded-xl bg-secondary/60 px-4 py-3"
            >
              <dt className="text-sm text-muted-foreground">{item.label}</dt>
              <dd className="text-xl font-semibold tabular-nums">{nights(item.value)}</dd>
            </div>
          ))}
        </dl>
      </section>

      <section aria-labelledby="ocupacao-dia-titulo" className="flex flex-col gap-4">
        <h2 id="ocupacao-dia-titulo" className="text-2xl font-semibold tracking-tight">
          Ocupação por dia
        </h2>
        <ol className="flex flex-col gap-1.5 rounded-2xl border border-border bg-card p-4 sm:p-5">
          {k.occupancyByDay.map((day) => (
            <li key={day.date} className="flex items-center gap-3 text-sm">
              <span className="w-20 shrink-0 tabular-nums text-muted-foreground">
                {dayLabel(day.date)}
              </span>
              <span aria-hidden="true" className="h-3 min-w-0 flex-1 rounded-full bg-secondary">
                <span
                  className="block h-full rounded-full bg-primary"
                  style={{ width: `${Math.round(day.pct * 1000) / 10}%` }}
                />
              </span>
              <span className="w-14 shrink-0 text-right font-medium tabular-nums">
                {PERCENT.format(day.pct)}
              </span>
            </li>
          ))}
        </ol>
      </section>

      <section aria-labelledby="canais-titulo" className="flex flex-col gap-4">
        <h2 id="canais-titulo" className="text-2xl font-semibold tracking-tight">
          Reservas por canal
        </h2>
        {k.byChannel.length === 0 ? (
          <p className="rounded-2xl border border-dashed border-input/60 px-5 py-6 text-muted-foreground">
            Nenhuma noite vendida neste período.
          </p>
        ) : (
          <table className="w-full text-left text-sm">
            <thead className="text-muted-foreground">
              <tr className="border-b border-border">
                <th scope="col" className="py-2 pr-3 font-medium">
                  Canal
                </th>
                <th scope="col" className="py-2 pr-3 text-right font-medium">
                  Reservas
                </th>
                <th scope="col" className="py-2 text-right font-medium">
                  Diárias
                </th>
              </tr>
            </thead>
            <tbody>
              {k.byChannel.map((row) => (
                <tr key={row.channel} className="border-b border-border/60">
                  <th scope="row" className="py-3 pr-3 font-medium">
                    {CHANNEL[row.channel].label}
                  </th>
                  <td className="py-3 pr-3 text-right tabular-nums">{row.reservations}</td>
                  <td className="py-3 text-right tabular-nums">{formatBRL(row.revenue)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {k.externalNights > 0 ? (
          <p className="text-sm text-muted-foreground">
            Canais externos (sem receita conhecida): {nights(k.externalNights)} bloqueadas pelos
            calendários importados. Elas contam na ocupação, mas não na diária média.
          </p>
        ) : null}
      </section>

      <section aria-labelledby="hoje-titulo" className="flex flex-col gap-4">
        <h2 id="hoje-titulo" className="text-2xl font-semibold tracking-tight">
          Hoje, {fullDate(movements.today)}
        </h2>
        <div className="grid gap-4 sm:grid-cols-2">
          <MovementList
            title="Chegadas"
            icon={LogIn}
            empty="Nenhuma chegada prevista hoje."
            items={movements.arrivals}
            tenantSlug={tenantSlug}
          />
          <MovementList
            title="Saídas"
            icon={DoorOpen}
            empty="Nenhuma saída prevista hoje."
            items={movements.departures}
            tenantSlug={tenantSlug}
          />
        </div>
      </section>
    </div>
  );
}

function MovementList({
  title,
  icon: Icon,
  empty,
  items,
  tenantSlug,
}: {
  title: string;
  icon: typeof LogIn;
  empty: string;
  items: TodayMovement[];
  tenantSlug: string;
}) {
  return (
    <article className="flex min-w-0 flex-col gap-3 rounded-2xl border border-border bg-card p-5">
      <h3 className="flex items-center gap-2 font-heading text-lg font-semibold">
        <Icon aria-hidden="true" className="size-5" strokeWidth={1.75} />
        {title}
        <span className="text-muted-foreground tabular-nums">({items.length})</span>
      </h3>
      {items.length === 0 ? (
        <p className="text-sm text-muted-foreground">{empty}</p>
      ) : (
        <ul className="flex flex-col">
          {items.map((m) => (
            <li key={`${m.code}-${m.roomName}`}>
              <Link
                href={`/${tenantSlug}/reservas/${m.code}`}
                className="flex min-h-11 items-center justify-between gap-3 rounded-lg px-2 hover:bg-muted"
              >
                <span className="min-w-0 truncate">{m.guestName}</span>
                <span className="shrink-0 text-sm text-muted-foreground">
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
