/**
 * Indicadores do período, como função pura sobre um dataset já lido do banco
 * (`load.ts`). Fórmulas da spec 5A §5.4 (spec geral 9.9):
 *
 * - noites disponíveis = quartos ativos × dias − noites de manutenção;
 * - ocupação = (vendidas + externas) ÷ disponíveis;
 * - ADR = receita de diárias ÷ vendidas (sem as externas, que não têm receita conhecida);
 * - receita de diárias = todas as noites do snapshot no período; vendidas = só as noites em
 *   que o hóspede ficou (uma diária cobrada e não usada é receita, mas não ocupa o quarto);
 * - RevPAR = receita de diárias ÷ disponíveis;
 * - caixa = pagamentos aprovados no período − estornos aprovados no período.
 *
 * Toda razão com denominador zero vale 0. Dinheiro em centavos inteiros (ADR e RevPAR
 * arredondados ao centavo). O período é [from, to): `to` é exclusivo.
 */
import type { PaymentMethod, ReservationChannel } from '@/generated/prisma/enums';
import { addDays, diffDays, eachNight, type LocalDate, parseLocalDate } from '@/lib/dates';
import { ALL_PAYMENT_METHODS } from '@/modules/reservations/payment-methods';

export const MAX_PERIOD_DAYS = 366;

export interface KpiDataset {
  from: LocalDate;
  /** Exclusivo. */
  to: LocalDate;
  activeRooms: number;
  maintenanceNights: number;
  externalNights: number;
  /**
   * Uma linha por noite do snapshot de preço (`priceBreakdown`), pela data da noite. Toda
   * noite entra na receita de diárias (competência), inclusive as cobradas e não usadas
   * numa saída antecipada; `sold` marca só as noites em que o quarto ficou com o hóspede
   * (dentro das datas atuais da estadia, ocupação não liberada) e conta em vendidas,
   * ocupação, ADR e reservas por canal.
   */
  roomNights: {
    date: LocalDate;
    amount: number;
    channel: ReservationChannel;
    reservationId: string;
    sold: boolean;
  }[];
  /** Consumos não estornados, pela data de lançamento no fuso do hotel. */
  extras: { date: LocalDate; amount: number }[];
  /** Pagamentos aprovados no período; estorno com `isRefund`. */
  cash: {
    amount: number;
    isRefund: boolean;
    method: PaymentMethod;
    date: LocalDate;
    code: string;
  }[];
  /**
   * Manutenção e externos de cada dia, para a barra diária. Opcional: sem ele, a barra usa
   * os quartos ativos inteiros e só as noites vendidas.
   */
  byDay?: { date: LocalDate; maintenance: number; external: number }[];
}

export interface ChannelKpi {
  channel: ReservationChannel;
  reservations: number;
  revenue: number;
}

export interface Kpis {
  availableNights: number;
  soldNights: number;
  externalNights: number;
  /** Fração (0.55 = 55%). */
  occupancy: number;
  adr: number;
  revpar: number;
  roomsRevenue: number;
  extrasRevenue: number;
  cashIn: number;
  /** Caixa líquido por meio, com a quantidade de recebimentos (sem contar estornos). */
  cashByMethod: { method: PaymentMethod; total: number; count: number }[];
  byChannel: ChannelKpi[];
  occupancyByDay: { date: LocalDate; pct: number }[];
}

const ratio = (num: number, den: number): number => (den > 0 ? num / den : 0);

export function computeKpis(d: KpiDataset): Kpis {
  const inPeriod = (date: LocalDate) => date >= d.from && date < d.to;
  const days = eachNight(d.from, d.to);
  const availableNights = Math.max(0, d.activeRooms * days.length - d.maintenanceNights);

  const nights = d.roomNights.filter((n) => inPeriod(n.date));
  const sold = nights.filter((n) => n.sold);
  const roomsRevenue = nights.reduce((sum, n) => sum + n.amount, 0);
  const extrasRevenue = d.extras.reduce((sum, e) => (inPeriod(e.date) ? sum + e.amount : sum), 0);
  const cashByMethod = ALL_PAYMENT_METHODS.map((method) => ({ method, total: 0, count: 0 }));
  const byMethod = new Map(cashByMethod.map((row) => [row.method, row]));
  for (const payment of d.cash) {
    const row = byMethod.get(payment.method)!;
    row.total += payment.isRefund ? -payment.amount : payment.amount;
    if (!payment.isRefund) row.count += 1;
  }
  const cashIn = cashByMethod.reduce((sum, row) => sum + row.total, 0);

  // Canais na ordem em que aparecem; reservas (com noite vendida) contadas uma vez por canal.
  const channels = new Map<ReservationChannel, { ids: Set<string>; revenue: number }>();
  for (const n of nights) {
    const c = channels.get(n.channel) ?? { ids: new Set<string>(), revenue: 0 };
    if (n.sold) c.ids.add(n.reservationId);
    c.revenue += n.amount;
    channels.set(n.channel, c);
  }
  const byChannel = [...channels].map(([channel, c]) => ({
    channel,
    reservations: c.ids.size,
    revenue: c.revenue,
  }));

  const soldPerDay = new Map<LocalDate, number>();
  for (const n of sold) soldPerDay.set(n.date, (soldPerDay.get(n.date) ?? 0) + 1);
  const detail = new Map((d.byDay ?? []).map((b) => [b.date, b]));
  const occupancyByDay = days.map((date) => {
    const b = detail.get(date);
    const available = Math.max(0, d.activeRooms - (b?.maintenance ?? 0));
    const occupied = (soldPerDay.get(date) ?? 0) + (b?.external ?? 0);
    return { date, pct: Math.min(1, ratio(occupied, available)) };
  });

  return {
    availableNights,
    soldNights: sold.length,
    externalNights: d.externalNights,
    occupancy: ratio(sold.length + d.externalNights, availableNights),
    adr: Math.round(ratio(roomsRevenue, sold.length)),
    revpar: Math.round(ratio(roomsRevenue, availableNights)),
    roomsRevenue,
    extrasRevenue,
    cashIn,
    cashByMethod,
    byChannel,
    occupancyByDay,
  };
}

export type PeriodPreset = 'hoje' | '7d' | 'mes' | 'mes-passado' | 'datas';

export interface Period {
  preset: PeriodPreset;
  from: LocalDate;
  /** Exclusivo. */
  to: LocalDate;
  /** Aviso quando as datas escolhidas não valem (o período volta para "Este mês"). */
  error: string | null;
}

function firstOfMonth(d: LocalDate): LocalDate {
  return `${d.slice(0, 8)}01` as LocalDate;
}

function nextMonth(first: LocalDate): LocalDate {
  return firstOfMonth(addDays(first, 31));
}

function previousMonth(first: LocalDate): LocalDate {
  return firstOfMonth(addDays(first, -1));
}

function parseDate(v: unknown): LocalDate | null {
  if (typeof v !== 'string') return null;
  try {
    return parseLocalDate(v);
  } catch {
    return null;
  }
}

/**
 * Período a partir da URL (`?periodo=hoje|7d|mes|mes-passado` ou `?de=...&ate=...`, com o
 * "até" inclusive como a pessoa escolhe). Padrão: este mês. Datas que não valem voltam para
 * este mês, com um aviso.
 */
export function resolvePeriod(
  query: Record<string, string | string[] | undefined>,
  today: LocalDate,
): Period {
  const month = firstOfMonth(today);
  const thisMonth: Period = { preset: 'mes', from: month, to: nextMonth(month), error: null };
  if (query.de !== undefined || query.ate !== undefined) {
    const from = parseDate(query.de);
    const last = parseDate(query.ate);
    if (!from || !last) return { ...thisMonth, error: 'Escolha as duas datas do período.' };
    if (last < from) {
      return { ...thisMonth, error: 'A data final precisa ser depois da inicial.' };
    }
    const to = addDays(last, 1);
    if (diffDays(from, to) > MAX_PERIOD_DAYS) {
      return { ...thisMonth, error: `O período pode ter no máximo ${MAX_PERIOD_DAYS} dias.` };
    }
    return { preset: 'datas', from, to, error: null };
  }
  switch (query.periodo) {
    case 'hoje':
      return { preset: 'hoje', from: today, to: addDays(today, 1), error: null };
    case '7d':
      return { preset: '7d', from: addDays(today, -6), to: addDays(today, 1), error: null };
    case 'mes-passado':
      return { preset: 'mes-passado', from: previousMonth(month), to: month, error: null };
    default:
      return thisMonth;
  }
}
