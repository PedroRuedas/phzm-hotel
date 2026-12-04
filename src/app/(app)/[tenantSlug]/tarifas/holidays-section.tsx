import { CalendarHeart } from 'lucide-react';

import { brazilianHolidays } from '@/modules/rates/holidays';

import { AddHolidayForm, RemoveHolidayForm } from './holiday-forms';

/** 'YYYY-MM-DD' → '13/06/2030' (sem fuso: é só texto). */
export function formatDay(date: string): string {
  return `${date.slice(8, 10)}/${date.slice(5, 7)}/${date.slice(0, 4)}`;
}

/**
 * Feriados que acionam regras do tipo "Feriado": os nacionais (calculados, só leitura) do
 * ano da prévia e os locais do hotel (cadastro livre).
 */
export function HolidaysSection({
  tenantSlug,
  year,
  local,
}: {
  tenantSlug: string;
  year: number;
  local: Array<{ id: string; date: string; name: string }>;
}) {
  const national = brazilianHolidays(year);
  return (
    <section
      aria-labelledby="feriados-titulo"
      className="flex flex-col gap-6 rounded-2xl border border-border bg-card p-5 sm:p-7"
    >
      <div className="flex flex-col gap-1">
        <h2 id="feriados-titulo" className="text-2xl font-semibold tracking-tight">
          Feriados
        </h2>
        <p className="text-sm text-muted-foreground">
          Regras do tipo “Feriado” valem na noite do feriado e na véspera.
        </p>
      </div>

      <div className="flex flex-col gap-3">
        <h3 className="font-sans text-base font-semibold">Feriados locais</h3>
        {local.length === 0 ? (
          <p className="flex items-center gap-2.5 text-sm text-muted-foreground">
            <CalendarHeart aria-hidden="true" className="size-5 shrink-0" strokeWidth={1.75} />
            Nenhum feriado local. Cadastre o aniversário da cidade ou o padroeiro.
          </p>
        ) : (
          <ul
            aria-label="Feriados locais"
            className="divide-y divide-border border-y border-border"
          >
            {local.map((h) => (
              <li key={h.id} className="flex flex-wrap items-center justify-between gap-x-4 py-1.5">
                <span className="flex min-w-0 items-baseline gap-3">
                  <time dateTime={h.date} className="text-sm text-muted-foreground tabular-nums">
                    {formatDay(h.date)}
                  </time>
                  <span className="font-medium">{h.name}</span>
                </span>
                <RemoveHolidayForm
                  tenantSlug={tenantSlug}
                  holidayId={h.id}
                  name={h.name}
                  label={`${formatDay(h.date)}, ${h.name}`}
                />
              </li>
            ))}
          </ul>
        )}
        <AddHolidayForm tenantSlug={tenantSlug} />
      </div>

      <div className="flex flex-col gap-3 border-t border-border pt-6">
        <h3 className="font-sans text-base font-semibold">Nacionais em {year}</h3>
        <p className="text-sm text-muted-foreground">
          Calculados automaticamente, incluindo Carnaval e Corpus Christi.
        </p>
        <ul aria-label={`Feriados nacionais em ${year}`} className="grid gap-x-8 sm:grid-cols-2">
          {national.map((h) => (
            <li key={h.date} className="flex items-baseline gap-3 py-1.5 text-sm">
              <time dateTime={h.date} className="text-muted-foreground tabular-nums">
                {formatDay(h.date)}
              </time>
              <span>{h.name}</span>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
