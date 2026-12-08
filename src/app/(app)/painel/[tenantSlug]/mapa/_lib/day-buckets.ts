/** Recortes da lista do celular (pura, sem dependências: vai para o cliente). */
import type { LocalDate } from '@/lib/dates';
import type { MapBar } from '@/modules/reservations/map-view';

export interface DayBuckets {
  arrivals: MapBar[];
  inHouse: MapBar[];
  departures: MapBar[];
}

/** Um dia na recepção: quem chega, quem segue hospedado e quem sai. */
export function dayBuckets(bars: readonly MapBar[], day: LocalDate): DayBuckets {
  const out: DayBuckets = { arrivals: [], inHouse: [], departures: [] };
  for (const bar of bars) {
    if (bar.startDate === day) out.arrivals.push(bar);
    else if (bar.endDate === day) out.departures.push(bar);
    else if (bar.startDate < day && bar.endDate > day) out.inHouse.push(bar);
  }
  return out;
}
