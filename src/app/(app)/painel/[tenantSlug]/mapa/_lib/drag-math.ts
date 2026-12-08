/**
 * Matemática do arrastar no mapa, pura e em índices de dia. O único pixel que entra é o
 * deslocamento do ponteiro, convertido em colunas inteiras por `columnsFromPixels`; daí
 * em diante tudo é `LocalDate` + `addDays`.
 */
import { addDays, diffDays, type LocalDate } from '@/lib/dates';

export type DragMode = 'move' | 'start' | 'end';

export interface StayRange {
  roomId: string;
  checkIn: LocalDate;
  checkOut: LocalDate;
}

/** Deslocamento do ponteiro → colunas inteiras (a mais próxima). Largura inválida: 0. */
export function columnsFromPixels(dx: number, columnWidth: number): number {
  if (!Number.isFinite(columnWidth) || columnWidth <= 0 || !Number.isFinite(dx)) return 0;
  const columns = Math.round(dx / columnWidth);
  return columns === 0 ? 0 : columns; // sem -0
}

/**
 * Novo quarto e datas depois de arrastar `deltaDays` colunas.
 * - `move`: as duas datas andam juntas e o quarto passa a ser o de destino (se houver);
 * - `start`/`end`: só a ponta arrastada muda, no mesmo quarto, com ao menos 1 noite.
 */
export function applyDrag(
  range: StayRange,
  drag: { mode: DragMode; deltaDays: number; roomId?: string },
): StayRange {
  const { mode, deltaDays } = drag;
  if (mode === 'move') {
    return {
      roomId: drag.roomId ?? range.roomId,
      checkIn: addDays(range.checkIn, deltaDays),
      checkOut: addDays(range.checkOut, deltaDays),
    };
  }
  const nights = diffDays(range.checkIn, range.checkOut);
  if (mode === 'start') {
    const shift = Math.min(deltaDays, nights - 1);
    return { ...range, checkIn: addDays(range.checkIn, shift) };
  }
  const shift = Math.max(deltaDays, 1 - nights);
  return { ...range, checkOut: addDays(range.checkOut, shift) };
}

export function sameRange(a: StayRange, b: StayRange): boolean {
  return a.roomId === b.roomId && a.checkIn === b.checkIn && a.checkOut === b.checkOut;
}

/**
 * Faixa vazia arrastada da célula `a` até a `b` (índices de dia, inclusivos, em qualquer
 * ordem): entrada no primeiro dia, saída no dia seguinte ao último.
 */
export function rangeFromCells(
  from: LocalDate,
  a: number,
  b: number,
): { checkIn: LocalDate; checkOut: LocalDate } {
  const first = Math.min(a, b);
  const last = Math.max(a, b);
  return { checkIn: addDays(from, first), checkOut: addDays(from, last + 1) };
}

/**
 * Onde a barra cai na janela, em meias-colunas (2 por dia, de 0 a 2·days): a estadia vai do
 * meio do dia de entrada ao meio do dia de saída. Recortada nas bordas; fora da janela, null.
 */
export function barSpan(
  from: LocalDate,
  days: number,
  startDate: LocalDate,
  endDate: LocalDate,
): { start: number; end: number; clippedStart: boolean; clippedEnd: boolean } | null {
  const s = diffDays(from, startDate);
  const e = diffDays(from, endDate);
  if (e <= 0 || s >= days) return null;
  const clippedStart = s < 0;
  const clippedEnd = e > days - 1;
  return {
    start: clippedStart ? 0 : 2 * s + 1,
    end: clippedEnd ? 2 * days : 2 * e + 1,
    clippedStart,
    clippedEnd,
  };
}
