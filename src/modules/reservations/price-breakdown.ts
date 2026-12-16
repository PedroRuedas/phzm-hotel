/**
 * Leitura do `Stay.priceBreakdown` gravado (snapshot das noites). Há dois formatos: o atual
 * (`QuoteNight`, com `total` já com extras e desconto) e o curto antigo `{ date, price }`.
 * A ficha mostra as noites por aqui, e a saída antecipada "sem cobrar" corta por aqui.
 */
import { z } from 'zod';

import type { LocalDate } from '@/lib/dates';

import { localDate } from './shared';

export interface BreakdownNight {
  date: LocalDate;
  /** Centavos, já com extras e desconto. */
  total: number;
}

/** Noite do snapshot: `QuoteNight` (total) ou o formato curto antigo (price). */
const night = z
  .object({
    date: localDate,
    total: z.number().int().optional(),
    price: z.number().int().optional(),
  })
  .transform((n, ctx) => {
    const total = n.total ?? n.price;
    if (total === undefined) {
      ctx.addIssue({ code: 'custom', message: 'noite sem valor' });
      return z.NEVER;
    }
    return { date: n.date, total };
  });

/** Noites do snapshot; vazio se ele não puder ser lido. */
export function nightsOf(breakdown: unknown): BreakdownNight[] {
  const parsed = z.array(night).safeParse(breakdown);
  return parsed.success ? parsed.data : [];
}

/**
 * Corta as noites a partir de `from` (inclusive). `kept` são os itens originais das noites
 * que ficam, no formato em que estavam gravados; `removed` é a soma das noites cortadas.
 * Snapshot ilegível → `null` (não dá para saber o preço de cada noite).
 */
export function cutNights(
  breakdown: unknown,
  from: LocalDate,
): { kept: unknown[]; removed: number } | null {
  if (!Array.isArray(breakdown)) return null;
  const parsed = z.array(night).safeParse(breakdown);
  if (!parsed.success) return null;
  const kept: unknown[] = [];
  let removed = 0;
  parsed.data.forEach((n, i) => {
    if (n.date < from) kept.push(breakdown[i]);
    else removed += n.total;
  });
  return { kept, removed };
}
