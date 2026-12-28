import { ChevronLeft, ChevronRight } from 'lucide-react';
import Link from 'next/link';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { addDays, type LocalDate } from '@/lib/dates';
import { cn } from '@/lib/utils';

import { type MapDays, mapHref } from './_lib/query';
import { shortDate } from './labels';

/** Título, período e navegação da janela ("← semana / hoje / semana →", 14 ou 30 dias). */
export function MapHeader({
  tenantSlug,
  hotelName,
  from,
  today,
  days,
}: {
  tenantSlug: string;
  hotelName: string;
  from: LocalDate;
  today: LocalDate;
  days: MapDays;
}) {
  const last = addDays(from, days - 1);
  const atToday = from === today;
  return (
    <header className="flex flex-col gap-5">
      <div className="flex flex-col gap-1.5">
        <h1 className="text-4xl font-semibold tracking-tight sm:text-5xl">Mapa</h1>
        <p className="text-base text-muted-foreground">
          {hotelName},{' '}
          <span className="tabular-nums">
            {shortDate(from)} a {shortDate(last)}
          </span>
        </p>
      </div>
      <nav aria-label="Período do mapa" className="flex flex-wrap items-center gap-3">
        <div className="flex gap-2">
          <Button asChild variant="outline" size="icon" className="sm:w-auto sm:px-4">
            <Link
              href={mapHref(tenantSlug, { from: addDays(from, -7), days })}
              aria-label="Semana anterior"
            >
              <ChevronLeft aria-hidden="true" />
              <span className="hidden sm:inline">Semana</span>
            </Link>
          </Button>
          <Button asChild variant="outline">
            <Link
              href={mapHref(tenantSlug, { days })}
              aria-current={atToday ? 'date' : undefined}
              className={cn(atToday && 'border-input font-semibold')}
            >
              Hoje
            </Link>
          </Button>
          <Button asChild variant="outline" size="icon" className="sm:w-auto sm:px-4">
            <Link
              href={mapHref(tenantSlug, { from: addDays(from, 7), days })}
              aria-label="Próxima semana"
            >
              <span className="hidden sm:inline">Semana</span>
              <ChevronRight aria-hidden="true" />
            </Link>
          </Button>
        </div>
        <div className="flex gap-1 rounded-xl bg-secondary p-1" role="group" aria-label="Dias">
          {([14, 30] as const).map((n) => (
            <Link
              key={n}
              href={mapHref(tenantSlug, { from, days: n })}
              aria-current={n === days ? 'page' : undefined}
              className={cn(
                'inline-flex h-11 items-center rounded-lg px-4 text-[0.9375rem] font-medium tabular-nums',
                n === days
                  ? 'bg-card text-foreground'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              {n} dias
            </Link>
          ))}
        </div>
        <form action={`/${tenantSlug}/mapa`} className="flex flex-wrap items-center gap-2">
          <input type="hidden" name="dias" value={days} />
          <Label htmlFor="ir-para-data">Ir para data</Label>
          <Input
            key={from}
            id="ir-para-data"
            name="de"
            type="date"
            defaultValue={from}
            required
            className="w-auto"
          />
          <Button type="submit" variant="outline">
            Ir
          </Button>
        </form>
      </nav>
    </header>
  );
}
