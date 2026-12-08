import { BedDouble } from 'lucide-react';

import { diffDays } from '@/lib/dates';
import { formatBRL } from '@/lib/money';
import type { FolioStay } from '@/modules/reservations/folio';

import { dayLabel } from '../../mapa/labels';
import { fullDate, guestsLabel } from '../_lib/labels';
import { nightsLabel } from '../_lib/messages';

/** Estadias da reserva: quarto, datas, plano, hóspedes e o preço gravado noite a noite. */
export function StaysSection({ stays }: { stays: readonly FolioStay[] }) {
  return (
    <section aria-labelledby="estadias" className="flex flex-col gap-5">
      <h2 id="estadias" className="text-xl font-semibold tracking-tight sm:text-2xl">
        {stays.length === 1 ? 'Estadia' : 'Estadias'}
      </h2>
      <ol className="flex flex-col gap-8">
        {stays.map((stay) => {
          const nights = diffDays(stay.checkIn, stay.checkOut);
          return (
            <li key={stay.id} className="flex flex-col gap-4">
              <div className="flex items-start gap-3">
                <span className="mt-0.5 inline-flex size-9 shrink-0 items-center justify-center rounded-full bg-secondary">
                  <BedDouble aria-hidden="true" className="size-4" strokeWidth={1.75} />
                </span>
                <div className="flex min-w-0 flex-col gap-1">
                  <h3 className="text-lg font-semibold tracking-tight">
                    Quarto {stay.roomName}
                    <span className="font-sans text-base font-normal text-muted-foreground">
                      , {stay.roomTypeName}
                    </span>
                  </h3>
                  <p className="text-sm tabular-nums">
                    {fullDate(stay.checkIn)} a {fullDate(stay.checkOut)}, {nightsLabel(nights)}
                  </p>
                  <p className="text-sm text-muted-foreground">
                    {stay.ratePlanName}, {guestsLabel(stay.adults, stay.children)}
                  </p>
                </div>
              </div>
              <table className="w-full text-sm">
                <caption className="sr-only">Preço noite a noite do quarto {stay.roomName}</caption>
                <thead>
                  <tr className="text-left text-muted-foreground">
                    <th scope="col" className="py-1.5 font-normal">
                      Noite
                    </th>
                    <th scope="col" className="py-1.5 text-right font-normal">
                      Valor
                    </th>
                  </tr>
                </thead>
                <tbody className="tabular-nums">
                  {stay.nights.map((n) => (
                    <tr key={n.date}>
                      <td className="py-1.5">{dayLabel(n.date)}</td>
                      <td className="py-1.5 text-right">{formatBRL(n.total)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr className="border-t border-border font-semibold">
                    <th scope="row" className="pt-2.5 text-left">
                      Total da estadia
                    </th>
                    <td className="pt-2.5 text-right tabular-nums">{formatBRL(stay.total)}</td>
                  </tr>
                </tfoot>
              </table>
              {stay.nights.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  O detalhe por noite não foi gravado nesta reserva.
                </p>
              ) : null}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
