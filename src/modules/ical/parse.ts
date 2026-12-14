/**
 * Leitura tolerante de calendários iCal (RFC 5545) das OTAs (Booking, Airbnb e outros).
 * Só interessa a ocupação: de cada `VEVENT` saem o `UID`, as datas e o `STATUS`. Resumo,
 * descrição e o resto são descartados (podem ter dados do hóspede).
 *
 * Datas (spec da Fase 4, "Datas"):
 * - `VALUE=DATE`: como está; `DTEND` é exclusivo (dia da saída);
 * - data-hora (`Z`, `TZID=` ou flutuante): vira a data no fuso do hotel;
 * - sem `DTEND`: uma noite; `DTEND <= DTSTART`: ignorado;
 * - evento que termina até hoje (fuso do hotel) é ignorado.
 */
import { createHash } from 'node:crypto';

import { addDays, parseLocalDate, todayIn, type LocalDate } from '@/lib/dates';

export interface IcalEvent {
  uid: string;
  startDate: LocalDate;
  endDate: LocalDate;
  cancelled: boolean;
}

export class IcalParseError extends Error {
  constructor(readonly code: 'NOT_ICAL' | 'TOO_MANY_EVENTS') {
    super(
      code === 'NOT_ICAL'
        ? 'O endereço não devolveu um calendário iCal.'
        : 'O calendário tem eventos demais.',
    );
    this.name = 'IcalParseError';
  }
}

export interface ParseOptions {
  /** Fuso do hotel: datas-hora viram a data local dele. */
  timezone: string;
  /** Hoje no fuso do hotel. */
  today: LocalDate;
  /** Padrão: 2 000. */
  maxEvents?: number;
}

interface Property {
  name: string;
  params: Map<string, string>;
  value: string;
}

/** Linhas lógicas: uma linha que começa com espaço ou tab continua a anterior (§3.1). */
function unfold(body: string): string[] {
  const lines: string[] = [];
  for (const raw of body.split(/\r\n|\n|\r/)) {
    if ((raw.startsWith(' ') || raw.startsWith('\t')) && lines.length > 0) {
      lines[lines.length - 1] += raw.slice(1);
    } else {
      lines.push(raw);
    }
  }
  return lines;
}

function parseProperty(line: string): Property | null {
  const colon = line.indexOf(':');
  if (colon <= 0) return null;
  const [name = '', ...rest] = line.slice(0, colon).split(';');
  const params = new Map<string, string>();
  for (const param of rest) {
    const eq = param.indexOf('=');
    if (eq > 0) {
      params.set(param.slice(0, eq).toUpperCase(), param.slice(eq + 1).replace(/^"|"$/g, ''));
    }
  }
  return { name: name.toUpperCase(), params, value: line.slice(colon + 1) };
}

const DATE = /^(\d{4})(\d{2})(\d{2})$/;
const DATE_TIME = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/;

/** Diferença (ms) entre a hora de parede em `timezone` e UTC no instante `ms`. */
function zoneOffsetMs(timezone: string, ms: number): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(ms));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const wall = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
  );
  return wall - ms;
}

/** Hora de parede em `timezone` → instante. Duas passadas cobrem a troca de horário. */
function wallToInstant(wallMs: number, timezone: string): number {
  let instant = wallMs - zoneOffsetMs(timezone, wallMs);
  instant = wallMs - zoneOffsetMs(timezone, instant);
  return instant;
}

function validZone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/** Data local (fuso do hotel) de um `DTSTART`/`DTEND`, ou `null` se ilegível. */
function toLocalDate(prop: Property, hotelZone: string): LocalDate | null {
  const value = prop.value.trim();
  try {
    const date = DATE.exec(value);
    if (date) return parseLocalDate(`${date[1]}-${date[2]}-${date[3]}`);
    const dt = DATE_TIME.exec(value);
    if (!dt) return null;
    const [, y, mo, d, h, mi, s, utc] = dt;
    // Valida o dia (20270230 não existe) antes de montar o instante.
    parseLocalDate(`${y}-${mo}-${d}`);
    const wall = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
    let instant = wall;
    if (!utc) {
      const tzid = prop.params.get('TZID');
      const zone = tzid && validZone(tzid) ? tzid : hotelZone;
      instant = wallToInstant(wall, zone);
    }
    return todayIn(hotelZone, new Date(instant));
  } catch {
    return null;
  }
}

function fallbackUid(start: Property, end: Property | undefined): string {
  return createHash('sha256')
    .update(`${start.value.trim()}|${end?.value.trim() ?? ''}`)
    .digest('hex');
}

export function parseIcal(body: string, opts: ParseOptions): IcalEvent[] {
  if (!/^BEGIN:VCALENDAR\s*$/im.test(body)) throw new IcalParseError('NOT_ICAL');
  const maxEvents = opts.maxEvents ?? 2000;
  const byUid = new Map<string, IcalEvent>();
  let count = 0;
  // Pilha de componentes: só as propriedades do VEVENT de topo contam (não as do VALARM).
  const stack: string[] = [];
  let current: Map<string, Property> | null = null;

  for (const line of unfold(body)) {
    const prop = parseProperty(line);
    if (!prop) continue;
    if (prop.name === 'BEGIN') {
      const component = prop.value.trim().toUpperCase();
      stack.push(component);
      if (component === 'VEVENT' && stack.length === 2) {
        count += 1;
        if (count > maxEvents) throw new IcalParseError('TOO_MANY_EVENTS');
        current = new Map();
      }
      continue;
    }
    if (prop.name === 'END') {
      const component = stack.pop();
      if (component === 'VEVENT' && stack.length === 1 && current) {
        const event = toEvent(current, opts);
        if (event) {
          // Reinsere para a última ocorrência ficar na posição dela.
          byUid.delete(event.uid);
          byUid.set(event.uid, event);
        }
        current = null;
      }
      continue;
    }
    if (current && stack.length === 2 && !current.has(prop.name)) current.set(prop.name, prop);
  }
  return [...byUid.values()];
}

function toEvent(props: Map<string, Property>, opts: ParseOptions): IcalEvent | null {
  const start = props.get('DTSTART');
  if (!start) return null;
  const end = props.get('DTEND');
  const startDate = toLocalDate(start, opts.timezone);
  if (!startDate) return null;
  const endDate = end ? toLocalDate(end, opts.timezone) : addDays(startDate, 1);
  if (!endDate || endDate <= startDate) return null;
  // Terminou até hoje: nenhuma noite futura para bloquear.
  if (endDate <= opts.today) return null;
  const uid = props.get('UID')?.value.trim() || fallbackUid(start, end);
  const cancelled = props.get('STATUS')?.value.trim().toUpperCase() === 'CANCELLED';
  return { uid, startDate, endDate, cancelled };
}
