import { ArrowDownRight, BedDouble, Gem } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { formatBRL } from '@/lib/money';
import type { PublicRoomCategory } from '@/modules/public-hotel/public-hotel';
import type { PublicStay } from '@/modules/public-hotel/stay';

import { RateTable } from './rate-table';

export function RateCards({
  categories,
  stay,
}: {
  categories: PublicRoomCategory[];
  stay: PublicStay;
}) {
  return (
    <section id="tarifas" aria-labelledby="tarifas-titulo" className="scroll-mt-24">
      <h2
        id="tarifas-titulo"
        className="mb-5 font-heading text-3xl font-semibold tracking-tight sm:text-4xl"
      >
        Tarifas por acomodação
      </h2>
      {categories.length === 0 ? (
        <p className="rounded-2xl border border-border p-6 text-muted-foreground">
          Nenhuma acomodação cadastrada para consulta.
        </p>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {categories.map((category) => {
            const Icon = category.premium ? Gem : BedDouble;
            return (
              <article
                key={category.name}
                className="flex flex-col gap-5 rounded-2xl border border-border bg-card p-5 sm:p-6"
              >
                <div className="flex flex-wrap items-center gap-3">
                  <span className="grid size-10 shrink-0 place-items-center rounded-lg bg-secondary text-secondary-foreground">
                    <Icon aria-hidden="true" className="size-5" />
                  </span>
                  <h3 className="flex-1 font-heading text-xl font-semibold">{category.name}</h3>
                  <span className="rounded-full bg-secondary px-3 py-1 text-xs font-semibold text-secondary-foreground">
                    {category.availableCount}{' '}
                    {category.availableCount === 1 ? 'quarto livre' : 'quartos livres'}
                  </span>
                </div>
                {category.description && (
                  <p className="text-sm text-muted-foreground">{category.description}</p>
                )}
                <RateTable prices={category.prices} guests={stay.guests} />
                <div className="mt-auto flex flex-wrap items-end justify-between gap-3 border-t border-border pt-4">
                  <div className="grid gap-1">
                    <p className="text-sm text-muted-foreground">
                      Total · {stay.nights} {stay.nights === 1 ? 'noite' : 'noites'}
                    </p>
                    <p className="text-lg font-semibold tabular-nums">
                      {category.total === null ? 'Capacidade excedida' : formatBRL(category.total)}
                    </p>
                  </div>
                  <Button variant="outline" asChild className="h-11">
                    <a href="#mapa-3d">
                      Ver no mapa 3D <ArrowDownRight aria-hidden="true" />
                    </a>
                  </Button>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
