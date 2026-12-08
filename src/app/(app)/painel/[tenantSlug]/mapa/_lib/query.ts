/**
 * Query string do mapa (`?de=AAAA-MM-DD&dias=14|30`), lida no servidor.
 * Valor inválido nunca lança: cai no padrão (hoje do hotel, 14 dias).
 */
import { z } from 'zod';

import { parseLocalDate, type LocalDate } from '@/lib/dates';

export type MapDays = 14 | 30;
export interface MapQuery {
  from?: LocalDate;
  days: MapDays;
}

type RawParam = string | string[] | undefined;

function isLocalDate(s: string): boolean {
  try {
    parseLocalDate(s);
    return true;
  } catch {
    return false;
  }
}

const fromParam = z
  .string()
  .refine(isLocalDate)
  .transform((s) => s as LocalDate)
  .optional()
  .catch(undefined);
const daysParam = z
  .enum(['14', '30'])
  .transform((v) => Number(v) as MapDays)
  .catch(14);

export function parseMapQuery(params: { de?: RawParam; dias?: RawParam }): MapQuery {
  const from = fromParam.parse(params.de);
  const days = daysParam.parse(params.dias);
  return from ? { from, days } : { days };
}

/** Link do mapa para a janela pedida; omite o que é padrão (`dias=14`, sem `de`). */
export function mapHref(tenantSlug: string, query: MapQuery): string {
  const params = new URLSearchParams();
  if (query.from) params.set('de', query.from);
  if (query.days !== 14) params.set('dias', String(query.days));
  const qs = params.toString();
  return `/painel/${tenantSlug}/mapa${qs ? `?${qs}` : ''}`;
}
