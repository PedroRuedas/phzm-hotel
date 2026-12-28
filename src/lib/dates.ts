/**
 * Datas de estadia como strings 'YYYY-MM-DD' (sem fuso). Toda aritmética é feita em UTC,
 * então o fuso do processo nunca influencia o resultado. `Date` só cruza a fronteira
 * para o Prisma (`@db.Date`, meia-noite UTC) via toDbDate/fromDbDate.
 */
export type LocalDate = string & { readonly __brand: 'LocalDate' };

const DAY_MS = 24 * 60 * 60 * 1000;
const PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function toUtcMs(d: string): number {
  const m = PATTERN.exec(d);
  if (!m) throw new RangeError(`Data inválida: "${d}" (esperado YYYY-MM-DD)`);
  const [y, mo, da] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, da));
  // Date.UTC normaliza (2026-02-30 vira março) e mapeia anos 0-99 para 19xx: confere a ida e volta.
  date.setUTCFullYear(y);
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== da) {
    throw new RangeError(`Data inexistente: "${d}"`);
  }
  return date.getTime();
}

function fromUtcMs(ms: number): LocalDate {
  const dt = new Date(ms);
  if (!Number.isFinite(dt.getTime()) || dt.getUTCFullYear() < 0 || dt.getUTCFullYear() > 9999) {
    throw new RangeError('Data fora do intervalo suportado');
  }
  const y = String(dt.getUTCFullYear()).padStart(4, '0');
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}` as LocalDate;
}

export function parseLocalDate(s: string): LocalDate {
  toUtcMs(s);
  return s as LocalDate;
}

export function addDays(d: LocalDate, n: number): LocalDate {
  if (!Number.isInteger(n)) throw new RangeError(`n deve ser inteiro: ${n}`);
  return fromUtcMs(toUtcMs(d) + n * DAY_MS);
}

export function diffDays(from: LocalDate, to: LocalDate): number {
  return Math.round((toUtcMs(to) - toUtcMs(from)) / DAY_MS);
}

/** Noites do intervalo [checkIn, checkOut). Vazio se checkOut <= checkIn. */
export function eachNight(checkIn: LocalDate, checkOut: LocalDate): LocalDate[] {
  const n = diffDays(checkIn, checkOut);
  const nights: LocalDate[] = [];
  for (let i = 0; i < n; i++) nights.push(addDays(checkIn, i));
  return nights;
}

/** 0 = domingo. */
export function weekday(d: LocalDate): 0 | 1 | 2 | 3 | 4 | 5 | 6 {
  return new Date(toUtcMs(d)).getUTCDay() as 0 | 1 | 2 | 3 | 4 | 5 | 6;
}

/** "Hoje" no fuso do hotel (nunca o do servidor). */
export function todayIn(timezone: string, now: Date): LocalDate {
  const s = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  return parseLocalDate(s);
}

/** Um formatador por fuso: criar o `Intl.DateTimeFormat` custa mais que formatar. */
const offsetFormatters = new Map<string, Intl.DateTimeFormat>();

function offsetFormatter(timezone: string): Intl.DateTimeFormat {
  let formatter = offsetFormatters.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    offsetFormatters.set(timezone, formatter);
  }
  return formatter;
}

/** Diferença (ms) entre o relógio de parede do fuso e o UTC no instante dado. */
export function zoneOffsetMs(timezone: string, instant: number): number {
  const parts = offsetFormatter(timezone).formatToParts(new Date(instant));
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((p) => p.type === type)?.value);
  const wall = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
  );
  return wall - Math.floor(instant / 1000) * 1000;
}

/** Instante da meia-noite de `d` no fuso do hotel (início do dia para filtrar `timestamptz`). */
export function startOfDayIn(timezone: string, d: LocalDate): Date {
  const wallMidnight = toUtcMs(d);
  // Duas passadas: o deslocamento é o do próprio instante (muda em horário de verão).
  const first = wallMidnight - zoneOffsetMs(timezone, wallMidnight);
  return new Date(wallMidnight - zoneOffsetMs(timezone, first));
}

/** Formato que o Prisma usa para `@db.Date`: meia-noite UTC. */
export function toDbDate(d: LocalDate): Date {
  return new Date(toUtcMs(d));
}

export function fromDbDate(d: Date): LocalDate {
  return fromUtcMs(d.getTime());
}
