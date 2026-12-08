import { ChevronLeft, ChevronRight, Tag } from 'lucide-react';
import Link from 'next/link';

import { Button } from '@/components/ui/button';
import { weekday } from '@/lib/dates';
import { formatBRL, formatBRLCompact } from '@/lib/money';
import { cn } from '@/lib/utils';
import type { RatePreview as Preview, RatePreviewNight } from '@/modules/rates/preview';

const WEEKDAYS = [
  ['Dom', 'domingo'],
  ['Seg', 'segunda-feira'],
  ['Ter', 'terça-feira'],
  ['Qua', 'quarta-feira'],
  ['Qui', 'quinta-feira'],
  ['Sex', 'sexta-feira'],
  ['Sáb', 'sábado'],
] as const;

const MONTH_FORMAT = new Intl.DateTimeFormat('pt-BR', {
  month: 'long',
  year: 'numeric',
  timeZone: 'UTC',
});

export function monthLabel(month: string): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return MONTH_FORMAT.format(new Date(Date.UTC(y, m - 1, 1)));
}

export function shiftMonth(month: string, delta: number): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const index = y * 12 + (m - 1) + delta;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}`;
}

/** Semanas de domingo a sábado; `null` = célula vazia antes do dia 1 ou depois do último. */
function weeks(nights: RatePreviewNight[]): Array<Array<RatePreviewNight | null>> {
  const first = nights[0];
  if (!first) return [];
  const cells: Array<RatePreviewNight | null> = [
    ...Array.from({ length: weekday(first.date) }, () => null),
    ...nights,
  ];
  while (cells.length % 7 !== 0) cells.push(null);
  const rows: Array<Array<RatePreviewNight | null>> = [];
  for (let i = 0; i < cells.length; i += 7) rows.push(cells.slice(i, i + 7));
  return rows;
}

/**
 * Calendário do mês com o preço de cada noite. Preço completo em telas largas; nas
 * menores só o número (o "em reais" está no título), para caber 7 colunas em 390px.
 */
export function RatePreview({
  preview,
  typeName,
  hrefFor,
}: {
  preview: Preview;
  typeName: string;
  hrefFor: (month: string) => string;
}) {
  const label = monthLabel(preview.month);
  const people = preview.adults === 1 ? '1 adulto' : `${preview.adults} adultos`;

  return (
    <section
      aria-labelledby="previa-titulo"
      className="flex flex-col gap-5 rounded-2xl border border-border bg-card p-4 sm:p-7"
    >
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div className="flex flex-col gap-1">
          <h2 id="previa-titulo" className="text-2xl font-semibold tracking-tight">
            Prévia de <span className="first-letter:uppercase">{label}</span>
          </h2>
          <p className="text-sm text-muted-foreground">
            Preço da noite em reais para {people} em {typeName}, plano {preview.ratePlan.name}.
          </p>
        </div>
        <div className="flex gap-2">
          <Button asChild variant="outline" size="icon">
            <Link href={hrefFor(shiftMonth(preview.month, -1))} aria-label="Mês anterior">
              <ChevronLeft aria-hidden="true" className="size-5" />
            </Link>
          </Button>
          <Button asChild variant="outline" size="icon">
            <Link href={hrefFor(shiftMonth(preview.month, 1))} aria-label="Próximo mês">
              <ChevronRight aria-hidden="true" className="size-5" />
            </Link>
          </Button>
        </div>
      </div>

      <table className="w-full table-fixed border-separate border-spacing-0.5 sm:border-spacing-1">
        <caption className="sr-only">
          Preço por noite em {label}, {people}. Noites com regra de preço levam o ícone de etiqueta.
        </caption>
        <thead>
          <tr>
            {WEEKDAYS.map(([short, long]) => (
              <th
                key={short}
                scope="col"
                abbr={long}
                className="pb-1 text-xs font-medium text-muted-foreground sm:text-sm"
              >
                {short}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {weeks(preview.nights).map((week, i) => (
            <tr key={i}>
              {week.map((night, j) => {
                if (!night) return <td key={j} />;
                const past = night.date < preview.today;
                const isToday = night.date === preview.today;
                return (
                  <td
                    key={night.date}
                    data-date={night.date}
                    title={night.ruleName ?? undefined}
                    className={cn(
                      'h-14 rounded-lg px-1 py-1.5 align-top sm:h-20 sm:px-2.5 sm:py-2',
                      night.ruleName ? 'bg-accent' : 'bg-background',
                      past && 'opacity-60',
                      isToday && 'ring-2 ring-foreground ring-inset',
                    )}
                  >
                    <div className="flex h-full flex-col justify-between gap-1">
                      <div className="flex items-center justify-between gap-1">
                        <time
                          dateTime={night.date}
                          className={cn('text-xs sm:text-sm', isToday && 'font-bold')}
                        >
                          {Number(night.date.slice(8))}
                          {isToday ? <span className="sr-only"> (hoje)</span> : null}
                        </time>
                        {night.ruleName ? (
                          <Tag
                            aria-hidden="true"
                            className="size-3 shrink-0 text-muted-foreground sm:size-3.5"
                            strokeWidth={2}
                          />
                        ) : null}
                      </div>
                      <p
                        className={cn(
                          'text-xs leading-tight whitespace-nowrap tabular-nums sm:text-sm xl:text-[0.9375rem]',
                          night.ruleName && 'font-semibold',
                        )}
                      >
                        {/* Abaixo de 1280px a coluna não comporta "R$ 1.234,56": só o número. */}
                        <span aria-hidden="true" className="xl:hidden">
                          {formatBRLCompact(night.total)}
                        </span>
                        <span className="sr-only xl:not-sr-only">{formatBRL(night.total)}</span>
                        {night.ruleName ? (
                          <span className="sr-only">, regra {night.ruleName}</span>
                        ) : null}
                      </p>
                    </div>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <p className="flex items-center gap-2 text-sm text-muted-foreground">
        <Tag aria-hidden="true" className="size-4 shrink-0" strokeWidth={1.75} />
        Noite com regra de preço (passe o mouse para ver qual).
      </p>
    </section>
  );
}
