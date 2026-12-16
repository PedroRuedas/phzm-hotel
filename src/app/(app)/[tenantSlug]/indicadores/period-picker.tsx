import Link from 'next/link';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { addDays } from '@/lib/dates';
import { cn } from '@/lib/utils';
import type { Period, PeriodPreset } from '@/modules/dashboard/kpis';

const PRESETS: { preset: Exclude<PeriodPreset, 'datas'>; label: string; query: string }[] = [
  { preset: 'hoje', label: 'Hoje', query: '?periodo=hoje' },
  { preset: '7d', label: 'Últimos 7 dias', query: '?periodo=7d' },
  { preset: 'mes', label: 'Este mês', query: '' },
  { preset: 'mes-passado', label: 'Mês passado', query: '?periodo=mes-passado' },
];

/**
 * Escolha do período pela URL: atalhos como links e as datas num formulário GET (funciona
 * sem JavaScript). O "até" aparece inclusive, como a pessoa pensa no período.
 */
export function PeriodPicker({ basePath, period }: { basePath: string; period: Period }) {
  return (
    <div className="flex flex-col gap-4">
      <nav aria-label="Período" className="flex flex-wrap gap-2">
        {PRESETS.map(({ preset, label, query }) => {
          const current = period.preset === preset;
          return (
            <Link
              key={preset}
              href={`${basePath}${query}`}
              aria-current={current ? 'page' : undefined}
              className={cn(
                'inline-flex h-11 items-center rounded-full border px-4 text-[0.9375rem] font-medium transition-colors',
                current
                  ? 'border-primary bg-primary text-primary-foreground'
                  : 'border-border bg-background hover:bg-muted',
              )}
            >
              {label}
            </Link>
          );
        })}
      </nav>
      <form method="get" action={basePath} className="flex flex-wrap items-end gap-3">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="periodo-de">De</Label>
          <Input
            id="periodo-de"
            name="de"
            type="date"
            required
            defaultValue={period.from}
            className="w-auto tabular-nums"
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="periodo-ate">Até</Label>
          <Input
            id="periodo-ate"
            name="ate"
            type="date"
            required
            defaultValue={addDays(period.to, -1)}
            className="w-auto tabular-nums"
          />
        </div>
        <Button type="submit" variant={period.preset === 'datas' ? 'default' : 'outline'}>
          Ver datas
        </Button>
      </form>
      {period.error ? (
        <p role="alert" className="text-sm text-destructive">
          {period.error} Mostrando este mês.
        </p>
      ) : null}
    </div>
  );
}
