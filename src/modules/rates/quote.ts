/**
 * Motor de tarifas: função pura, sem I/O. Todo total de reserva sai daqui.
 * Dinheiro em centavos inteiros; arredondamento half-up por noite, em aritmética inteira.
 */
import { addDays, eachNight, weekday, type LocalDate } from '@/lib/dates';

export type PriceRuleKind = 'DATE_OVERRIDE' | 'HOLIDAY' | 'SEASON' | 'WEEKEND';
export type PriceRule = {
  id: string;
  kind: PriceRuleKind;
  startDate: LocalDate | null;
  endDate: LocalDate | null;
  weekdays: number[];
  amount: number | null;
  pctAdjust: number | null;
  minStay: number | null;
  createdAt: Date;
};
export type QuoteInput = {
  roomType: {
    basePrice: number;
    baseOccupancy: number;
    maxOccupancy: number;
    extraAdultPrice: number;
    thirdAdultSurcharge?: number;
    extraChildPrice: number;
  };
  ratePlan: { id: string; discountPct: number };
  rules: PriceRule[];
  holidays: LocalDate[];
  checkIn: LocalDate;
  checkOut: LocalDate;
  adults: number;
  children: number;
};
export type QuoteNight = {
  date: LocalDate;
  base: number;
  extras: number;
  discount: number;
  total: number;
  ruleId: string | null;
};
export type Quote = {
  nights: QuoteNight[];
  subtotal: number;
  discount: number;
  total: number;
  minStay: number;
  minStayViolated: boolean;
};
export class InvalidStayError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidStayError';
  }
}

/** Ordem de precedência: menor índice vence. */
const PRECEDENCE: Record<PriceRuleKind, number> = {
  DATE_OVERRIDE: 0,
  HOLIDAY: 1,
  SEASON: 2,
  WEEKEND: 3,
};

/** round-half-up de a/b para a >= 0 e b > 0, sem ponto flutuante. */
function divHalfUp(a: number, b: number): number {
  return Math.floor((2 * a + b) / (2 * b));
}

function inWindow(rule: PriceRule, d: LocalDate): boolean {
  if (rule.startDate !== null && d < rule.startDate) return false;
  if (rule.endDate !== null && d > rule.endDate) return false;
  return true;
}

function applies(rule: PriceRule, d: LocalDate, holidays: ReadonlySet<string>): boolean {
  if (!inWindow(rule, d)) return false;
  switch (rule.kind) {
    case 'DATE_OVERRIDE':
    case 'SEASON':
      // Sem janela completa, a regra não tem alcance definido: não se aplica.
      return rule.startDate !== null && rule.endDate !== null;
    case 'HOLIDAY':
      // A noite que começa em d é de feriado se d ou d+1 for feriado (cobre a véspera).
      return holidays.has(d) || holidays.has(addDays(d, 1));
    case 'WEEKEND':
      return rule.weekdays.includes(weekday(d));
  }
}

function winningRule(
  rules: readonly PriceRule[],
  d: LocalDate,
  holidays: ReadonlySet<string>,
): PriceRule | null {
  let best: PriceRule | null = null;
  for (const r of rules) {
    if (!applies(r, d, holidays)) continue;
    if (
      best === null ||
      PRECEDENCE[r.kind] < PRECEDENCE[best.kind] ||
      (PRECEDENCE[r.kind] === PRECEDENCE[best.kind] &&
        r.createdAt.getTime() > best.createdAt.getTime())
    ) {
      best = r;
    }
  }
  return best;
}

function rulePrice(rule: PriceRule, basePrice: number): number {
  if (rule.amount !== null) return rule.amount;
  if (rule.pctAdjust !== null) return divHalfUp(basePrice * (100 + rule.pctAdjust), 100);
  return basePrice;
}

function validate(input: QuoteInput): void {
  const { checkIn, checkOut, adults, children, roomType } = input;
  if (checkOut <= checkIn) {
    throw new InvalidStayError('A data de saída deve ser posterior à de entrada.');
  }
  if (!Number.isInteger(adults) || adults < 1) {
    throw new InvalidStayError('É preciso ao menos 1 adulto.');
  }
  if (!Number.isInteger(children) || children < 0) {
    throw new InvalidStayError('Número de crianças inválido.');
  }
  if (adults + children > roomType.maxOccupancy) {
    throw new InvalidStayError(
      `Ocupação acima do máximo do tipo de quarto (${roomType.maxOccupancy}).`,
    );
  }
}

export function quoteStay(input: QuoteInput): Quote {
  validate(input);
  const { roomType, ratePlan, rules, adults, children } = input;
  const holidays = new Set<string>(input.holidays);

  // Extras por noite, independentes das regras.
  const extraAdults = Math.max(0, adults - roomType.baseOccupancy);
  const freeSlots = Math.max(0, roomType.baseOccupancy - adults);
  const extraChildren = Math.max(0, children - freeSlots);
  const thirdAdultSurcharge = adults === 3 ? (roomType.thirdAdultSurcharge ?? 0) : 0;
  const extras =
    extraAdults * roomType.extraAdultPrice +
    extraChildren * roomType.extraChildPrice +
    thirdAdultSurcharge;

  const nights: QuoteNight[] = [];
  let minStay = 1;
  for (const date of eachNight(input.checkIn, input.checkOut)) {
    const rule = winningRule(rules, date, holidays);
    const base = rule === null ? roomType.basePrice : rulePrice(rule, roomType.basePrice);
    const gross = base + extras;
    const total = divHalfUp(gross * (100 - ratePlan.discountPct), 100);
    nights.push({ date, base, extras, discount: gross - total, total, ruleId: rule?.id ?? null });
    minStay = Math.max(minStay, rule?.minStay ?? 1);
  }

  const total = nights.reduce((s, n) => s + n.total, 0);
  const discount = nights.reduce((s, n) => s + n.discount, 0);
  return {
    nights,
    subtotal: total + discount,
    discount,
    total,
    minStay,
    minStayViolated: nights.length < minStay,
  };
}
