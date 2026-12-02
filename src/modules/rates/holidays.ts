import { addDays, parseLocalDate, type LocalDate } from '@/lib/dates';

export type Holiday = { date: LocalDate; name: string; optional: boolean };

const MIN_YEAR = 1900;
const MAX_YEAR = 2299;

const FIXED: ReadonlyArray<readonly [string, string]> = [
  ['01-01', 'Confraternização Universal'],
  ['04-21', 'Tiradentes'],
  ['05-01', 'Dia do Trabalho'],
  ['09-07', 'Independência do Brasil'],
  ['10-12', 'Nossa Senhora Aparecida'],
  ['11-02', 'Finados'],
  ['11-15', 'Proclamação da República'],
  ['11-20', 'Dia Nacional de Zumbi e da Consciência Negra'],
  ['12-25', 'Natal'],
];

/** Páscoa gregoriana (Meeus/Jones/Butcher). */
function easterSunday(year: number): LocalDate {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return parseLocalDate(
    `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
  );
}

/**
 * Feriados nacionais do ano, ordenados por data. Os opcionais (Carnaval, Corpus Christi)
 * também contam para tarifa: é quando a pousada lota.
 */
export function brazilianHolidays(year: number): Holiday[] {
  if (!Number.isInteger(year) || year < MIN_YEAR || year > MAX_YEAR) {
    throw new RangeError(`Ano fora do intervalo ${MIN_YEAR}..${MAX_YEAR}: ${year}`);
  }
  const yyyy = String(year);
  const list: Holiday[] = FIXED.map(([md, name]) => ({
    date: parseLocalDate(`${yyyy}-${md}`),
    name,
    optional: false,
  }));
  const easter = easterSunday(year);
  list.push(
    { date: addDays(easter, -2), name: 'Sexta-feira Santa', optional: false },
    { date: addDays(easter, -48), name: 'Carnaval', optional: true },
    { date: addDays(easter, -47), name: 'Carnaval', optional: true },
    { date: addDays(easter, 60), name: 'Corpus Christi', optional: true },
  );
  return list.sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0));
}
