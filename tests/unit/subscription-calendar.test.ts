import { describe, expect, it } from 'vitest';

import { todayIn, zoneOffsetMs } from '@/lib/dates';
import { CARD_LEAD_DAYS } from '@/modules/billing/card-rules';
import {
  addCalendarMonths,
  CARD_MP_NEXT_MAX_EXTRA_DAYS,
  cardMpNextPlausible,
  cardNextChargeAt,
  cardNextRecurrence,
  cardPeriodEnd,
} from '@/modules/billing/subscription-sync';

describe('addCalendarMonths', () => {
  it.each([
    ['2034-01-31T10:23:45.123Z', '2034-02-28T10:23:45.123Z'],
    ['2036-01-31T10:23:45.123Z', '2036-02-29T10:23:45.123Z'],
  ])('limita o dia ao fim do mês em UTC (%s)', (start, end) => {
    expect(addCalendarMonths(new Date(start), 1)).toEqual(new Date(end));
  });

  it('preserva o dia civil e horário local quando a data UTC já virou', () => {
    const zone = 'America/Sao_Paulo';
    const end = addCalendarMonths(new Date('2034-02-01T01:00:00Z'), 1, zone);
    expect(todayIn(zone, end)).toBe('2034-02-28');
    expect(end).toEqual(new Date('2034-03-01T01:00:00Z'));
    expect(addCalendarMonths(end, 1, zone)).toEqual(new Date('2034-03-29T01:00:00Z'));
  });

  it('preserva o relógio local quando o offset muda pelo horário de verão', () => {
    expect(addCalendarMonths(new Date('2026-02-15T17:30:45.123Z'), 1, 'America/New_York')).toEqual(
      new Date('2026-03-15T16:30:45.123Z'),
    );
  });

  it('resolve a hora inexistente no início do horário de verão sem mudar o dia', () => {
    expect(addCalendarMonths(new Date('2026-02-08T07:30:00Z'), 1, 'America/New_York')).toEqual(
      new Date('2026-03-08T07:30:00Z'),
    );
  });

  it('usa a primeira ocorrência da hora repetida no fim do horário de verão', () => {
    expect(addCalendarMonths(new Date('2026-10-01T05:30:00Z'), 1, 'America/New_York')).toEqual(
      new Date('2026-11-01T05:30:00Z'),
    );
  });

  it('limita 29/02 ao último dia de fevereiro na renovação anual', () => {
    expect(addCalendarMonths(new Date('2036-02-29T12:00:00Z'), 12)).toEqual(
      new Date('2037-02-28T12:00:00Z'),
    );
  });
});

// ---------------------------------------------------------------------------
// Cartão: fim do período de uma cobrança aprovada (spec 6B §5.1, `cardPeriodEnd`)
// ---------------------------------------------------------------------------

const SP = 'America/Sao_Paulo';
const ZONES = [SP, 'America/Manaus', 'America/Rio_Branco'] as const;
const DAY = 24 * 60 * 60 * 1000;

/** Data civil `YYYY-MM-DD` de um instante no fuso. */
const civil = (zone: string, d: Date): string =>
  new Date(d.getTime() + zoneOffsetMs(zone, d.getTime())).toISOString().slice(0, 10);

/** Dias entre duas datas civis. */
function days(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY);
}

function civilAddDays(date: string, n: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
}

/** Soma meses a uma data civil, limitando o dia ao tamanho do mês (o oráculo do MP). */
function civilAddMonths(date: string, months: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const lastDay = new Date(Date.UTC(y, m - 1 + months + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + months, Math.min(d, lastDay))).toISOString().slice(0, 10);
}

/** O instante da data civil `date` às `hh:mm` locais no fuso. */
function at(zone: string, date: string, hh: number, mm = 0): Date {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const wall = Date.UTC(y, m - 1, d, hh, mm);
  const first = wall - zoneOffsetMs(zone, wall);
  return new Date(wall - zoneOffsetMs(zone, first));
}

/** Hora local `hh:mm` de um instante. */
function localTime(zone: string, d: Date): string {
  return new Date(d.getTime() + zoneOffsetMs(zone, d.getTime())).toISOString().slice(11, 16);
}

/** Oráculo: a recorrência `k` do MP em data civil (o `start_date` + k ciclos, dia limitado). */
const recurrence = (anchorDate: string, k: number, step: number) =>
  civilAddMonths(anchorDate, k * step);

/** Oráculo: a primeira recorrência com data civil estritamente depois de `after`. */
function oracleNext(anchorDate: string, after: string, step: number): string {
  for (let k = 0; ; k += 1) {
    const r = recurrence(anchorDate, k, step);
    if (r > after) return r;
  }
}

/** PRNG determinístico (mulberry32): os casos são os mesmos em toda execução. */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)) };
}

type Case = {
  zone: string;
  step: 1 | 12;
  anchor: Date;
  approvedAt: Date;
  base: Date;
  /**
   * Data civil (no fuso do hotel) da cobrança REAL seguinte do MP, tirada do cenário e não da
   * regra: a recorrência depois da que está sendo paga.
   */
  nextCharge: string;
  label: string;
};

/**
 * Presente máximo (P2): a folga, mais até 3 dias de fim de mês (28/02 → 31/03), mais 1 dia da
 * tolerância de uma aprovação processada na véspera local da recorrência (27/02 às 23:00 pagando a
 * de 28/02, ou um recycling aprovado na véspera da seguinte).
 */
const MAX_GIFT = CARD_LEAD_DAYS + 4;

/** Confere P1, P2 e P3 para um caso e devolve o fim. */
function checkCase(c: Case): Date {
  const { zone, step, anchor, approvedAt, base, nextCharge, label } = c;
  const end = cardPeriodEnd({ base, approvedAt, anchor, timeZone: zone, cycleMonths: step });
  const natural = addCalendarMonths(base, step, zone);
  const naturalDate = civilAddMonths(civil(zone, base), step);
  expect(civil(zone, natural), label).toBe(naturalDate);
  const endDate = civil(zone, end);
  // P1: nunca menos que um ciclo a partir da base.
  expect(end.getTime(), label).toBeGreaterThanOrEqual(natural.getTime());
  expect(endDate >= naturalDate, label).toBe(true);
  // P2: presente pequeno, nunca quase dois ciclos.
  expect(days(naturalDate, endDate), label).toBeLessThanOrEqual(MAX_GIFT);
  // P3: a cobrança real seguinte cai pelo menos CARD_LEAD_DAYS dias civis antes do fim.
  expect(days(nextCharge, endDate), label).toBeGreaterThanOrEqual(CARD_LEAD_DAYS);
  // O fim fica na hora local do vencimento natural.
  expect(localTime(zone, end), label).toBe(localTime(zone, natural));
  return end;
}

describe('cardNextRecurrence', () => {
  it('bate com o oráculo civil em todo dia e hora, nos 3 fusos', () => {
    const r = rng(7_2026);
    for (const zone of ZONES) {
      for (const step of [1, 12] as const) {
        for (let anchorDay = 1; anchorDay <= 31; anchorDay += 1) {
          const anchorDate = `2035-${step === 1 ? '01' : '03'}-${String(anchorDay).padStart(2, '0')}`;
          const anchor = at(zone, anchorDate, r.int(0, 23), r.int(0, 59));
          for (let i = 0; i < 4; i += 1) {
            const after = at(zone, civilAddDays(anchorDate, r.int(-5, 900)), r.int(0, 23));
            expect(
              civil(zone, cardNextRecurrence(anchor, after, zone, step)),
              `${zone} ${anchor.toISOString()} ${after.toISOString()}`,
            ).toBe(oracleNext(anchorDate, civil(zone, after), step));
          }
        }
      }
    }
  });

  it('dia 31: limitado ao tamanho do mês, sempre contado do start_date', () => {
    const anchor = at(SP, '2035-01-31', 12);
    expect(civil(SP, cardNextRecurrence(anchor, at(SP, '2035-01-31', 23, 59), SP, 1))).toBe(
      '2035-02-28',
    );
    expect(civil(SP, cardNextRecurrence(anchor, at(SP, '2035-02-28', 0, 1), SP, 1))).toBe(
      '2035-03-31',
    );
    expect(civil(SP, cardNextRecurrence(anchor, at(SP, '2036-02-28', 9), SP, 1))).toBe(
      '2036-02-29',
    );
  });

  it('antes do start_date, a primeira recorrência é o próprio start_date', () => {
    const anchor = at(SP, '2035-06-27', 12);
    expect(cardNextRecurrence(anchor, at(SP, '2035-06-10', 12), SP, 1)).toEqual(anchor);
    // No mesmo dia civil, mesmo antes da hora do start_date: a seguinte.
    expect(civil(SP, cardNextRecurrence(anchor, at(SP, '2035-06-27', 6), SP, 1))).toBe(
      '2035-07-27',
    );
  });

  it('anual: 29/02 vira 28/02 nos anos sem dia 29', () => {
    const anchor = at(SP, '2036-02-29', 12);
    expect(civil(SP, cardNextRecurrence(anchor, at(SP, '2036-02-29', 12), SP, 12))).toBe(
      '2037-02-28',
    );
    expect(civil(SP, cardNextRecurrence(anchor, at(SP, '2039-03-01', 12), SP, 12))).toBe(
      '2040-02-29',
    );
  });
});

describe('cardPeriodEnd: cenários', () => {
  it('(a) cobrança no dia da recorrência às 09:00Z, start_date às 15:00Z, hotel em atraso: R_next + 3', () => {
    // Cobra dia 28 (start_date 28/03 15:00Z); 28/03 recusada, vencimento 31/03 passou. A cobrança
    // de 28/04 passa às 09:00Z (06:00 no hotel): credita de agora até 28/05 + 3 = 31/05.
    const end = cardPeriodEnd({
      base: new Date('2035-04-28T09:00:00.000Z'),
      approvedAt: new Date('2035-04-28T09:00:00.000Z'),
      anchor: new Date('2035-03-28T15:00:00.000Z'),
      timeZone: SP,
      cycleMonths: 1,
    });
    expect(end).toEqual(new Date('2035-05-31T09:00:00.000Z'));
  });

  it('(b) anual com Pix anual pago no atraso: exatamente 1 ano, nunca 2', () => {
    // Âncora 28/03/2035; Pix anual de 05/04/2035 pagou até 05/04/2036; a cobrança de 28/03/2036.
    const end = cardPeriodEnd({
      base: at(SP, '2036-04-05', 12),
      approvedAt: at(SP, '2036-03-28', 12),
      anchor: at(SP, '2035-03-28', 12),
      timeZone: SP,
      cycleMonths: 12,
    });
    expect(civil(SP, end)).toBe('2037-04-05');
  });

  it('(c) Pix pago no dia 15 e a cobrança do dia 28: um mês por cobrança, folga estável', () => {
    const anchor = at(SP, '2035-03-28', 12);
    let due = at(SP, '2035-05-15', 12);
    const gaps: number[] = [];
    for (let k = 1; k <= 3; k += 1) {
      const chargedAt = at(SP, recurrence('2035-03-28', k, 1), 12);
      const end = cardPeriodEnd({
        base: due,
        approvedAt: chargedAt,
        anchor,
        timeZone: SP,
        cycleMonths: 1,
      });
      expect(civil(SP, end)).toBe(civilAddMonths(civil(SP, due), 1));
      gaps.push(days(recurrence('2035-03-28', k + 1, 1), civil(SP, end)));
      due = end;
    }
    expect(gaps).toEqual([18, 17, 18]);
  });

  it('(d) vencimento 31/01 e cobrança no dia 28 por 12 meses: folga entre 3 e 6', () => {
    const anchor = at(SP, '2035-01-28', 12);
    let due = at(SP, '2035-01-31', 12);
    const ends: string[] = [];
    for (let k = 0; k < 12; k += 1) {
      const end = cardPeriodEnd({
        base: due,
        approvedAt: at(SP, recurrence('2035-01-28', k, 1), 12),
        anchor,
        timeZone: SP,
        cycleMonths: 1,
      });
      const gap = days(recurrence('2035-01-28', k + 1, 1), civil(SP, end));
      expect(gap >= 3 && gap <= 6, `${k}: ${gap}`).toBe(true);
      ends.push(civil(SP, end));
      due = end;
    }
    // Fevereiro limita 31 a 28: a cobrança de janeiro vai a 03/03 (28/02 + 3), e daí em diante o
    // vencimento fica no dia 03. Doze cobranças pagam um ano e 3 dias.
    expect(ends[0]).toBe('2035-03-03');
    expect(ends[11]).toBe('2036-02-03');
  });

  it('(e) Rio Branco: o MP processa a recorrência na véspera local (00:30 BRT) e o hotel em atraso', () => {
    // start_date 28/03 15:00Z (10:00 em Rio Branco). A de 28/04 foi recusada, o hotel está em
    // atraso. O MP processa a de 28/05 às 00:30 BRT = 03:30Z = 27/05 22:30 no hotel; o sync roda
    // às 03:31Z. A cobrança paga é a de 28/05: a seguinte é a de 28/06, que o MP pode processar a
    // qualquer hora do dia 28. O fim vai a 28/06 + 3 = 01/07, na hora local do natural (22:31).
    const RB = 'America/Rio_Branco';
    const now = new Date('2035-05-28T03:31:00.000Z');
    const end = cardPeriodEnd({
      base: now,
      approvedAt: now,
      anchor: new Date('2035-03-28T15:00:00.000Z'),
      timeZone: RB,
      cycleMonths: 1,
    });
    expect(civil(RB, end)).toBe('2035-07-01');
    expect(end).toEqual(new Date('2035-07-02T03:31:00.000Z'));
    // A cobrança de 28/06 às 23:59 no hotel ainda é antes do vencimento.
    expect(end.getTime()).toBeGreaterThan(at(RB, '2035-06-28', 23, 59).getTime());
  });

  it('primeira cobrança "agora + 10 min" de um hotel em atraso: R_next + 3', () => {
    const now = new Date('2035-05-10T15:00:00.000Z');
    const anchor = new Date(now.getTime() + 10 * 60 * 1000);
    const end = cardPeriodEnd({
      base: anchor,
      approvedAt: anchor,
      anchor,
      timeZone: SP,
      cycleMonths: 1,
    });
    expect(civil(SP, end)).toBe('2035-06-13');
  });
});

describe('cardPeriodEnd: propriedades', () => {
  const HOURS: [number, number][] = [
    [0, 5],
    [6, 0],
    [12, 0],
    [23, 55],
  ];

  /**
   * O instante em que o MP processa a recorrência de data civil `date` (no fuso do hotel), por
   * tipo: `i % 4` = 0 qualquer hora do dia local; 1 às 09:00Z; 2 de 0 a 6 h antes da meia-noite
   * local do dia (o MP já virou o dia no fuso dele, o hotel não); 3 qualquer hora do dia local.
   */
  function chargeInstant(r: ReturnType<typeof rng>, zone: string, date: string, i: number): Date {
    if (i % 4 === 1) return new Date(`${date}T09:00:00.000Z`);
    if (i % 4 === 2) return at(zone, civilAddDays(date, -1), r.int(18, 23), r.int(0, 59));
    return at(zone, date, r.int(0, 23), r.int(0, 59));
  }

  it('P1–P3: âncora em todo dia 1..31, mensal e anual, com e sem atraso, Pix antecipado, véspera local, 3 fusos', () => {
    const r = rng(6_2026);
    let count = 0;
    for (const zone of ZONES) {
      for (const step of [1, 12] as const) {
        for (let anchorDay = 1; anchorDay <= 31; anchorDay += 1) {
          // Meses de 31 dias em anos bissextos e não: o dia existe no start_date.
          const year = r.int(2035, 2040);
          const month = [1, 3, 5, 7, 8, 10, 12][r.int(0, 6)]!;
          const anchorDate = `${year}-${String(month).padStart(2, '0')}-${String(anchorDay).padStart(2, '0')}`;
          const [ah, am] = HOURS[r.int(0, 3)]!;
          const anchor = at(zone, anchorDate, ah, am);
          for (let i = 0; i < 8; i += 1) {
            // Aprovação: de uma recorrência k (no dia local, às 09:00Z ou na véspera local) ou,
            // num dia qualquer depois do start_date, um recycling da última recorrência.
            const onRecurrence = i < 6;
            const k = r.int(0, step === 1 ? 14 : 3);
            const paidDate = onRecurrence
              ? recurrence(anchorDate, k, step)
              : civilAddDays(anchorDate, r.int(0, step === 1 ? 450 : 1500));
            const approvedAt = onRecurrence
              ? chargeInstant(r, zone, paidDate, i)
              : at(zone, paidDate, r.int(0, 23), r.int(0, 59));
            // A cobrança real seguinte: a recorrência k + 1; no recycling, a primeira depois do
            // dia da aprovação.
            const nextCharge = onRecurrence
              ? recurrence(anchorDate, k + 1, step)
              : oracleNext(anchorDate, paidDate, step);
            // Base: em atraso (agora), alinhada (vencimento 3 dias depois da recorrência) ou com
            // Pix antecipado (vencimento à frente da recorrência, até um ciclo e pouco).
            const kind = r.int(0, 2);
            const [bh, bm] = HOURS[r.int(0, 3)]!;
            const base =
              kind === 0
                ? approvedAt
                : kind === 1
                  ? at(zone, civilAddDays(paidDate, CARD_LEAD_DAYS), bh, bm)
                  : at(zone, civilAddDays(paidDate, r.int(0, step === 1 ? 40 : 400)), bh, bm);
            checkCase({
              zone,
              step,
              anchor,
              approvedAt,
              base: base.getTime() >= approvedAt.getTime() ? base : approvedAt,
              nextCharge,
              label: `${zone} ${step} âncora ${anchor.toISOString()} aprovada ${approvedAt.toISOString()} base ${base.toISOString()}`,
            });
            count += 1;
          }
        }
      }
    }
    expect(count).toBe(3 * 2 * 31 * 8);
  }, 60_000);

  it('P4: cobranças seguidas no dia da recorrência, vencimento em todo dia: crédito e folga estáveis', () => {
    const r = rng(4_2026);
    const dues: string[] = [];
    for (const prefix of ['2035-01', '2036-01', '2035-04']) {
      const last = prefix.endsWith('04') ? 30 : 31;
      for (let d = 1; d <= last; d += 1) dues.push(`${prefix}-${String(d).padStart(2, '0')}`);
    }
    for (let d = 1; d <= 29; d += 1) dues.push(`2036-02-${String(d).padStart(2, '0')}`);
    for (let d = 1; d <= 28; d += 1) dues.push(`2035-02-${String(d).padStart(2, '0')}`);

    dues.forEach((dueDate, i) => {
      const zone = ZONES[i % ZONES.length]!;
      for (const step of [1, 12] as const) {
        const [h, m] = HOURS[r.int(0, 3)]!;
        let due = at(zone, dueDate, h, m);
        // `cardStartDate`: o start_date é o vencimento − 3 dias.
        const anchor = new Date(due.getTime() - CARD_LEAD_DAYS * DAY);
        const anchorDate = civil(zone, anchor);
        const charges = step === 1 ? 14 : 4;
        for (let k = 0; k < charges; k += 1) {
          const chargedDate = recurrence(anchorDate, k, step);
          const approvedAt = chargeInstant(r, zone, chargedDate, k);
          const label = `${zone} ${step} vencimento ${dueDate} cobrança ${k}`;
          // Sem atraso: a cobrança cai antes do vencimento.
          expect(chargedDate < civil(zone, due), label).toBe(true);
          const nextCharge = recurrence(anchorDate, k + 1, step);
          const end = checkCase({ zone, step, anchor, approvedAt, base: due, nextCharge, label });
          const credited = days(civil(zone, due), civil(zone, end));
          if (step === 1) {
            expect(credited >= 28 && credited <= 34, `${label}: ${credited}`).toBe(true);
          } else {
            expect(credited >= 365 && credited <= 372, `${label}: ${credited}`).toBe(true);
          }
          const gap = days(nextCharge, civil(zone, end));
          expect(gap >= 3 && gap <= 6, `${label}: folga ${gap}`).toBe(true);
          due = end;
        }
      }
    });
  }, 60_000);

  it('P5: recusada no dia da recorrência e aprovada dias depois (atraso): credita de agora', () => {
    const r = rng(5_2026);
    for (const zone of ZONES) {
      for (const step of [1, 12] as const) {
        for (let anchorDay = 1; anchorDay <= 31; anchorDay += 2) {
          const anchorDate = `2035-${step === 1 ? '01' : '03'}-${String(anchorDay).padStart(2, '0')}`;
          const anchor = at(zone, anchorDate, 12);
          const k = r.int(0, step === 1 ? 13 : 2);
          const refusedDate = recurrence(anchorDate, k, step);
          const nextDate = recurrence(anchorDate, k + 1, step);
          // Vencimento 3 dias depois da recusa; aprovada depois do vencimento e antes da próxima
          // (inclusive na véspera dela).
          const due = at(zone, civilAddDays(refusedDate, CARD_LEAD_DAYS), 12);
          const after = r.int(CARD_LEAD_DAYS + 1, days(refusedDate, nextDate) - 1);
          const approvedAt = at(zone, civilAddDays(refusedDate, after), r.int(0, 23), r.int(0, 59));
          const base = approvedAt.getTime() > due.getTime() ? approvedAt : due;
          expect(base, `${zone} ${anchorDate}`).toEqual(approvedAt);
          const end = checkCase({
            zone,
            step,
            anchor,
            approvedAt,
            base,
            nextCharge: nextDate,
            label: `${zone} ${step} recusada ${refusedDate} aprovada ${approvedAt.toISOString()}`,
          });
          expect(civil(zone, end) >= civilAddMonths(civil(zone, approvedAt), step)).toBe(true);
        }
      }
    }
  }, 60_000);

  it('P6: o MP conta o dia em outro fuso (BRT ou UTC) e o start_date perto da meia-noite: nunca vence antes da cobrança seguinte', () => {
    // O start_date vem do vencimento (hora do cadastro ou do pagamento), então pode cair perto da
    // meia-noite; se o MP contar o dia dele em BRT ou UTC, o dia da recorrência no MP pode ser o
    // seguinte ao do hotel. A cobrança seguinte, processada a qualquer hora do dia do MP, cai
    // antes do vencimento, com pelo menos CARD_LEAD_DAYS − 1 dias civis de folga no hotel.
    const r = rng(8_2026);
    let count = 0;
    for (const zone of ZONES) {
      for (const mpZone of [SP, 'UTC']) {
        for (const step of [1, 12] as const) {
          for (let anchorDay = 1; anchorDay <= 31; anchorDay += 1) {
            const anchorDate = `2035-${step === 1 ? '01' : '03'}-${String(anchorDay).padStart(2, '0')}`;
            // Perto da meia-noite no hotel (inclusive já no dia seguinte no MP) ou qualquer hora.
            const anchor =
              r.int(0, 1) === 0
                ? at(zone, anchorDate, r.int(19, 23), r.int(0, 59))
                : at(zone, anchorDate, r.int(0, 23), r.int(0, 59));
            const mpAnchorDate = civil(mpZone, anchor);
            for (let i = 0; i < 4; i += 1) {
              const k = r.int(0, step === 1 ? 14 : 3);
              // A cobrança k, processada a qualquer hora do dia do MP.
              const approvedAt = at(
                mpZone,
                recurrence(mpAnchorDate, k, step),
                r.int(0, 23),
                r.int(0, 59),
              );
              const nextMpDate = recurrence(mpAnchorDate, k + 1, step);
              const nextLatest = at(mpZone, nextMpDate, 23, 59);
              const base = i % 2 === 0 ? approvedAt : new Date(approvedAt.getTime() + 3 * DAY);
              const end = cardPeriodEnd({
                base,
                approvedAt,
                anchor,
                timeZone: zone,
                cycleMonths: step,
              });
              const label = `${zone}/${mpZone} ${step} âncora ${anchor.toISOString()} aprovada ${approvedAt.toISOString()}`;
              const natural = addCalendarMonths(base, step, zone);
              expect(end.getTime(), label).toBeGreaterThanOrEqual(natural.getTime());
              expect(days(civil(zone, natural), civil(zone, end)), label).toBeLessThanOrEqual(
                MAX_GIFT,
              );
              expect(end.getTime(), label).toBeGreaterThan(nextLatest.getTime());
              expect(days(civil(zone, nextLatest), civil(zone, end)), label).toBeGreaterThanOrEqual(
                CARD_LEAD_DAYS - 1,
              );
              count += 1;
            }
          }
        }
      }
    }
    expect(count).toBe(3 * 2 * 2 * 31 * 4);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// Cartão: o `next_payment_date` do MP como âncora (`cardMpNextPlausible`, `mpNext`)
// ---------------------------------------------------------------------------

/** Presente máximo com o dado do MP: a folga mais os dias além de "aprovação + 1 ciclo". */
const MAX_GIFT_MP = CARD_LEAD_DAYS + CARD_MP_NEXT_MAX_EXTRA_DAYS;

describe('cardMpNextPlausible', () => {
  const approved = at(SP, '2035-03-15', 10);

  it('estritamente depois do dia da aprovação e até aprovação + 1 ciclo + 7 dias', () => {
    expect(MAX_GIFT_MP).toBe(10);
    const ok = (date: string, hh = 12) => cardMpNextPlausible(at(SP, date, hh), approved, SP, 1);
    expect(ok('2035-03-15', 23)).toBe(false); // o próprio dia (valor velho)
    expect(ok('2035-03-14')).toBe(false);
    expect(ok('2035-03-16', 0)).toBe(true);
    expect(ok('2035-04-15')).toBe(true);
    expect(ok('2035-04-22', 23)).toBe(true); // 15/04 + 7
    expect(ok('2035-04-23', 0)).toBe(false);
    expect(ok('2035-05-15')).toBe(false); // dois ciclos: absurdo
  });

  it('conta datas civis no fuso do hotel, não em UTC', () => {
    const RB = 'America/Rio_Branco';
    const a = at(RB, '2035-03-15', 21); // 16/03 02:00Z
    // 16/03 01:00Z ainda é 15/03 em Rio Branco: o mesmo dia da aprovação.
    expect(cardMpNextPlausible(new Date('2035-03-16T01:00:00.000Z'), a, RB, 1)).toBe(false);
    expect(cardMpNextPlausible(at(RB, '2035-03-16', 0, 5), a, RB, 1)).toBe(true);
    // O teto também é civil: 22/04 23:55 local é 23/04 em UTC.
    expect(cardMpNextPlausible(at(RB, '2035-04-22', 23, 55), a, RB, 1)).toBe(true);
  });

  it('anual: o ciclo é de 12 meses, com 29/02 limitado a 28/02', () => {
    const a = at(SP, '2036-02-29', 10);
    expect(cardMpNextPlausible(at(SP, '2037-03-07', 12), a, SP, 12)).toBe(true); // 28/02 + 7
    expect(cardMpNextPlausible(at(SP, '2037-03-08', 12), a, SP, 12)).toBe(false);
    expect(cardMpNextPlausible(at(SP, '2036-03-29', 12), a, SP, 12)).toBe(true);
  });
});

describe('cardPeriodEnd com o next_payment_date do MP', () => {
  it('caso do revisor: PENDING de 10/03 14:10 autorizado em 15/03 e o MP reancorado em 15/04 → fim 18/04', () => {
    const anchor = at(SP, '2035-03-10', 14, 10);
    const approvedAt = at(SP, '2035-03-15', 10);
    const base = approvedAt; // hotel em atraso: conta de agora
    const opts = { base, approvedAt, anchor, timeZone: SP, cycleMonths: 1 as const };
    // Sem o dado do MP: R_next = 10/04, natural = 15/04 10:00, e a cobrança real de 15/04 cai no
    // dia do vencimento.
    expect(cardPeriodEnd(opts)).toEqual(at(SP, '2035-04-15', 10));
    // Com ele: 15/04 + 3 = 18/04, na hora do natural.
    const end = cardPeriodEnd({ ...opts, mpNext: at(SP, '2035-04-15', 10) });
    expect(end).toEqual(at(SP, '2035-04-18', 10));
    // A cobrança seguinte (15/05, mpNext atualizado) paga mais um mês com a mesma folga.
    const next = cardPeriodEnd({
      ...opts,
      base: end,
      approvedAt: at(SP, '2035-04-15', 10, 5),
      mpNext: at(SP, '2035-05-15', 10),
    });
    expect(civil(SP, next)).toBe('2035-05-18');
  });

  it('um next_payment_date velho (o dia da aprovação), anterior ou absurdo é ignorado', () => {
    const anchor = at(SP, '2035-03-10', 14, 10);
    const approvedAt = at(SP, '2035-03-15', 10);
    const opts = { base: approvedAt, approvedAt, anchor, timeZone: SP, cycleMonths: 1 as const };
    const plain = cardPeriodEnd(opts);
    for (const mpNext of [
      at(SP, '2035-03-15', 22),
      at(SP, '2035-03-10', 14),
      at(SP, '2035-04-23', 12),
      at(SP, '2036-03-15', 12),
    ]) {
      expect(cardPeriodEnd({ ...opts, mpNext }), mpNext.toISOString()).toEqual(plain);
    }
    // Plausível mas antes de R_next + 3 e do natural: também não muda nada (nunca diminui).
    expect(cardPeriodEnd({ ...opts, mpNext: at(SP, '2035-03-20', 12) })).toEqual(plain);
  });

  it(`presente máximo provado: CARD_LEAD_DAYS + ${CARD_MP_NEXT_MAX_EXTRA_DAYS} dias, atingido com o hotel em atraso`, () => {
    // O limite é exato: atraso (base = aprovação) e o MP em aprovação + 1 ciclo + 7.
    for (const zone of ZONES) {
      for (const step of [1, 12] as const) {
        const approvedAt = at(zone, '2035-01-31', 10);
        const mpNext = at(zone, civilAddDays(civilAddMonths('2035-01-31', step), 7), 12);
        const end = cardPeriodEnd({
          base: approvedAt,
          approvedAt,
          anchor: at(zone, '2035-01-20', 9),
          timeZone: zone,
          cycleMonths: step,
          mpNext,
        });
        const natural = addCalendarMonths(approvedAt, step, zone);
        expect(days(civil(zone, natural), civil(zone, end))).toBe(MAX_GIFT_MP);
      }
    }
  });

  it('propriedades: o dado do MP só aumenta o fim, com P1, P3 e presente ≤ 10 dias, em muitos casos gerados', () => {
    const r = rng(11_2026);
    let count = 0;
    let plausible = 0;
    let raised = 0;
    let maxGift = 0;
    for (const zone of ZONES) {
      for (const step of [1, 12] as const) {
        for (let anchorDay = 1; anchorDay <= 31; anchorDay += 1) {
          const year = r.int(2035, 2040);
          const month = [1, 3, 5, 7, 8, 10, 12][r.int(0, 6)]!;
          const anchorDate = `${year}-${String(month).padStart(2, '0')}-${String(anchorDay).padStart(2, '0')}`;
          const anchor = at(zone, anchorDate, r.int(0, 23), r.int(0, 59));
          for (let i = 0; i < 10; i += 1) {
            // Aprovação num dia qualquer depois do start_date (inclusive dias depois, como numa
            // autorização tardia de um PENDING que o MP reancora).
            const paidDate = civilAddDays(anchorDate, r.int(0, step === 1 ? 450 : 1500));
            const approvedAt = at(zone, paidDate, r.int(0, 23), r.int(0, 59));
            const kind = r.int(0, 2);
            const base =
              kind === 0
                ? approvedAt
                : at(zone, civilAddDays(paidDate, r.int(0, step === 1 ? 40 : 400)), r.int(0, 23));
            const safeBase = base.getTime() >= approvedAt.getTime() ? base : approvedAt;
            // O MP: de 10 dias antes da aprovação até 1 ciclo + 20 dias depois, a qualquer hora.
            const span = days(paidDate, civilAddMonths(paidDate, step)) + 30;
            const mpDate = civilAddDays(paidDate, r.int(-10, span - 10));
            const mpNext = at(zone, mpDate, r.int(0, 23), r.int(0, 59));
            const opts = {
              base: safeBase,
              approvedAt,
              anchor,
              timeZone: zone,
              cycleMonths: step,
            };
            const label = `${zone} ${step} âncora ${anchor.toISOString()} aprovada ${approvedAt.toISOString()} base ${safeBase.toISOString()} mp ${mpNext.toISOString()}`;
            const plain = cardPeriodEnd(opts);
            const end = cardPeriodEnd({ ...opts, mpNext });
            const natural = addCalendarMonths(safeBase, step, zone);
            const naturalDate = civil(zone, natural);
            const endDate = civil(zone, end);
            // P1 e "só aumenta".
            expect(end.getTime(), label).toBeGreaterThanOrEqual(natural.getTime());
            expect(end.getTime(), label).toBeGreaterThanOrEqual(plain.getTime());
            // Presente: no máximo 10 dias além do natural.
            const gift = days(naturalDate, endDate);
            expect(gift, label).toBeLessThanOrEqual(MAX_GIFT_MP);
            maxGift = Math.max(maxGift, gift);
            // Hora local do vencimento natural.
            expect(localTime(zone, end), label).toBe(localTime(zone, natural));
            const ok = cardMpNextPlausible(mpNext, approvedAt, zone, step);
            const okOracle =
              mpDate > paidDate && mpDate <= civilAddDays(civilAddMonths(paidDate, step), 7);
            expect(ok, label).toBe(okOracle);
            if (ok) {
              plausible += 1;
              // P3 com o MP: a cobrança na data dele cai pelo menos 3 dias antes do fim.
              expect(days(mpDate, endDate), label).toBeGreaterThanOrEqual(CARD_LEAD_DAYS);
              if (end.getTime() > plain.getTime()) raised += 1;
            } else {
              expect(end, label).toEqual(plain);
            }
            count += 1;
          }
        }
      }
    }
    expect(count).toBe(3 * 2 * 31 * 10);
    // Os casos cobrem o dado do MP ignorado, aceito e decisivo, e o limite é alcançado.
    expect(plausible).toBeGreaterThan(count / 3);
    expect(raised).toBeGreaterThan(50);
    expect(maxGift).toBe(MAX_GIFT_MP);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// Cartão: "Próxima cobrança" do painel (`cardNextChargeAt`)
// ---------------------------------------------------------------------------

describe('cardNextChargeAt', () => {
  const anchor = at(SP, '2035-03-28', 12);

  /** A data civil da próxima cobrança, ou `'retrying'`. */
  function next(
    a: Date,
    lastApprovedAt: Date | null,
    now: Date,
    timeZone = SP,
    stepMonths = 1,
    mpNextAt: Date | null = null,
  ): string {
    const r = cardNextChargeAt({ anchor: a, lastApprovedAt, mpNextAt, now, timeZone, stepMonths });
    return r.retrying ? 'retrying' : civil(timeZone, r.at);
  }

  it('antes da primeira cobrança: o start_date', () => {
    const r = cardNextChargeAt({
      anchor,
      lastApprovedAt: null,
      now: at(SP, '2035-03-20', 9),
      timeZone: SP,
      stepMonths: 1,
    });
    expect(r).toEqual({ at: anchor, retrying: false });
    // No próprio dia, antes de o MP processar: ainda o start_date.
    expect(next(anchor, null, at(SP, '2035-03-28', 18))).toBe('2035-03-28');
  });

  it('depois de uma cobrança: a recorrência seguinte, mesmo com o vencimento bem à frente', () => {
    // (c): Pix pago em 15/04 (vencimento 15/05); a cobrança de 28/04 credita até 15/06. A
    // próxima cobrança é 28/05, não 15/06 − 3.
    expect(next(anchor, at(SP, '2035-04-28', 10), at(SP, '2035-05-02', 9))).toBe('2035-05-28');
    // (d): vencimento 31/01, cobrança no dia 28 de fevereiro: a seguinte é 28/03 (não 31/03).
    const d = at(SP, '2035-01-28', 12);
    expect(next(d, at(SP, '2035-02-28', 8), at(SP, '2035-03-01', 9))).toBe('2035-03-28');
  });

  it('no dia da recorrência, antes de o MP processar: hoje; depois de aprovada: a seguinte', () => {
    const last = at(SP, '2035-04-28', 10);
    expect(next(anchor, last, at(SP, '2035-05-28', 7))).toBe('2035-05-28');
    expect(next(anchor, at(SP, '2035-05-28', 6), at(SP, '2035-05-28', 7))).toBe('2035-06-28');
  });

  it('aprovada na véspera local (MP já no dia seguinte): conta como a do dia seguinte', () => {
    const RB = 'America/Rio_Branco';
    const a = new Date('2035-03-28T15:00:00.000Z');
    const approved = new Date('2035-05-28T03:30:00.000Z'); // 27/05 22:30 no hotel
    expect(next(a, approved, approved, RB)).toBe('2035-06-28');
  });

  it('mensal: a recorrência seguinte passou sem aprovação → em nova tentativa, não o ciclo seguinte', () => {
    const last = at(SP, '2035-03-28', 10);
    // 28/04 recusada; em 02/05 o MP ainda tenta: nada de "28/05".
    expect(next(anchor, last, at(SP, '2035-04-29', 9))).toBe('retrying');
    expect(next(anchor, last, at(SP, '2035-05-02', 9))).toBe('retrying');
    expect(next(anchor, last, at(SP, '2035-05-27', 23))).toBe('retrying');
    // No dia da recorrência do ciclo seguinte, o MP cobra esse ciclo: hoje.
    expect(next(anchor, last, at(SP, '2035-05-28', 9))).toBe('2035-05-28');
    // A primeira cobrança (o start_date) recusada também.
    expect(next(anchor, null, at(SP, '2035-04-02', 9))).toBe('retrying');
  });

  it('anual: a seguinte e a recusa', () => {
    const y = at(SP, '2036-02-29', 12);
    expect(next(y, at(SP, '2036-02-29', 13), at(SP, '2036-03-10', 9), SP, 12)).toBe('2037-02-28');
    // A de 28/02/2037 recusada: em nova tentativa até a de 29/02/2038 (limitada a 28/02).
    expect(next(y, at(SP, '2036-02-29', 13), at(SP, '2037-03-01', 9), SP, 12)).toBe('retrying');
    expect(next(y, at(SP, '2036-02-29', 13), at(SP, '2037-12-20', 9), SP, 12)).toBe('retrying');
    expect(next(y, at(SP, '2036-02-29', 13), at(SP, '2038-02-28', 9), SP, 12)).toBe('2038-02-28');
  });

  it('o next_payment_date do MP de hoje em diante vence a regra calculada (reancorado na autorização)', () => {
    // PENDING com start_date 10/03 autorizado e cobrado em 15/03: o MP diz 15/04, não 10/04.
    const a = at(SP, '2035-03-10', 14, 10);
    const last = at(SP, '2035-03-15', 10);
    expect(next(a, last, at(SP, '2035-03-20', 9))).toBe('2035-04-10');
    expect(next(a, last, at(SP, '2035-03-20', 9), SP, 1, at(SP, '2035-04-15', 10))).toBe(
      '2035-04-15',
    );
    // Sem a data do MP, em 11/04 a regra calculada acharia uma recusa; com ela, 15/04.
    expect(next(a, last, at(SP, '2035-04-11', 9))).toBe('retrying');
    expect(next(a, last, at(SP, '2035-04-11', 9), SP, 1, at(SP, '2035-04-15', 10))).toBe(
      '2035-04-15',
    );
    // Recusa no MP com a data de nova tentativa no futuro: ela.
    expect(
      next(
        anchor,
        at(SP, '2035-03-28', 10),
        at(SP, '2035-05-01', 9),
        SP,
        1,
        at(SP, '2035-05-03', 9),
      ),
    ).toBe('2035-05-03');
  });

  it('o next_payment_date do MP passado ou velho (o da cobrança já paga) é ignorado', () => {
    const last = at(SP, '2035-04-28', 10);
    // Passado: a regra calculada.
    expect(next(anchor, last, at(SP, '2035-05-02', 9), SP, 1, at(SP, '2035-04-28', 9))).toBe(
      '2035-05-28',
    );
    // Ainda o dia da cobrança que acabou de passar (o MP não atualizou): a seguinte, não hoje.
    expect(next(anchor, last, at(SP, '2035-04-28', 11), SP, 1, at(SP, '2035-04-28', 9))).toBe(
      '2035-05-28',
    );
    // Rio Branco: aprovada na véspera local e o MP ainda no dia da recorrência: a seguinte.
    const RB = 'America/Rio_Branco';
    const a = new Date('2035-03-28T15:00:00.000Z');
    const approved = new Date('2035-05-28T03:30:00.000Z'); // 27/05 22:30 no hotel
    expect(next(a, approved, approved, RB, 1, new Date('2035-05-28T15:00:00.000Z'))).toBe(
      '2035-06-28',
    );
  });
});
