import { describe, expect, it } from 'vitest';

import { todayIn } from '@/lib/dates';
import {
  addCalendarMonths,
  cardAnchoredPeriodEnd,
  cardCycleStart,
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

describe('cardAnchoredPeriodEnd', () => {
  const SP = 'America/Sao_Paulo';
  const DAY = 24 * 60 * 60 * 1000;

  it('vencimento 31/01 (cobra dia 28): fevereiro e março terminam 3 dias depois da cobrança', () => {
    const anchor = new Date('2035-01-28T15:00:00.000Z');
    // Teste até 31/01: o calendário daria 28/02; o MP cobra 28/02, então vai a 03/03.
    const feb = cardAnchoredPeriodEnd(
      addCalendarMonths(new Date('2035-01-31T15:00:00.000Z'), 1, SP),
      anchor,
      SP,
    );
    expect(feb).toEqual(new Date('2035-03-03T15:00:00.000Z'));
    // De 03/03, o calendário daria 03/04; o MP cobra 28/03, então volta a 31/03.
    expect(cardAnchoredPeriodEnd(addCalendarMonths(feb, 1, SP), anchor, SP)).toEqual(
      new Date('2035-03-31T15:00:00.000Z'),
    );
  });

  it('dia da recorrência 31 em mês de 30 dias: limitado ao fim do mês, mais 3 dias', () => {
    const anchor = new Date('2035-03-31T15:00:00.000Z');
    expect(cardAnchoredPeriodEnd(new Date('2035-05-03T15:00:00.000Z'), anchor, SP)).toEqual(
      new Date('2035-05-03T15:00:00.000Z'),
    );
    expect(cardAnchoredPeriodEnd(new Date('2035-06-03T15:00:00.000Z'), anchor, SP)).toEqual(
      new Date('2035-06-03T15:00:00.000Z'),
    );
  });

  it('primeira cobrança logo (atraso): o período vai até 3 dias depois da próxima', () => {
    const now = new Date('2035-05-10T15:00:00.000Z');
    const anchor = new Date(now.getTime() + 10 * 60 * 1000);
    expect(cardAnchoredPeriodEnd(addCalendarMonths(now, 1, SP), anchor, SP)).toEqual(
      new Date(addCalendarMonths(anchor, 1, SP).getTime() + 3 * DAY),
    );
  });

  it('anual: 3 dias depois da cobrança do ano seguinte', () => {
    const anchor = new Date('2035-01-28T15:00:00.000Z');
    expect(cardAnchoredPeriodEnd(new Date('2036-01-31T15:00:00.000Z'), anchor, SP, 12)).toEqual(
      new Date('2036-01-31T15:00:00.000Z'),
    );
  });

  it('Pix pago em atraso (dia 15) e a cobrança do dia 28: nunca menos que 1 mês − 3 dias', () => {
    // Cobra dia 28 (vencimento 31/03); o Pix de 15/04 pagou até 15/05. A cobrança de 28/04 começa
    // em 15/05: o calendário daria 15/06; 31/05 daria só 16 dias, então vai a 28/06 + 3 = 01/07.
    const anchor = new Date('2035-03-28T15:00:00.000Z');
    expect(cardAnchoredPeriodEnd(new Date('2035-06-15T15:00:00.000Z'), anchor, SP)).toEqual(
      new Date('2035-07-01T15:00:00.000Z'),
    );
    // Pix de 02/04 (até 02/05): 28/05 + 3 = 31/05 já dá 29 dias, então fica nele.
    expect(cardAnchoredPeriodEnd(new Date('2035-06-02T15:00:00.000Z'), anchor, SP)).toEqual(
      new Date('2035-05-31T15:00:00.000Z'),
    );
  });

  it('nunca menos que 1 mês − 3 dias, para qualquer início e dia de recorrência', () => {
    for (const anchorDay of [1, 15, 27, 28, 29, 30, 31]) {
      const anchor = new Date(Date.UTC(2035, 0, anchorDay, 15));
      for (let offset = 0; offset < 70; offset += 1) {
        const start = new Date(Date.UTC(2035, 1, 1, 15) + offset * DAY);
        const natural = addCalendarMonths(start, 1, SP);
        const end = cardAnchoredPeriodEnd(natural, anchor, SP);
        const floor = todayIn(SP, new Date(natural.getTime() - 3 * DAY));
        expect(todayIn(SP, end) >= floor, `${anchorDay} ${start.toISOString()}`).toBe(true);
        // E no máximo um ciclo a mais: o primeiro dia de cobrança + 3 depois do piso.
        expect(end.getTime() - natural.getTime()).toBeLessThan(32 * DAY);
      }
    }
  });

  it('anual com Pix pago em atraso: nunca menos que 1 ano − 3 dias, no dia da cobrança anual', () => {
    const anchor = new Date('2035-03-28T15:00:00.000Z');
    // Pix anual de 15/04/2035 até 15/04/2036; a cobrança anual de 28/03/2036 começa em 15/04/2036.
    expect(cardAnchoredPeriodEnd(new Date('2037-04-15T15:00:00.000Z'), anchor, SP, 12)).toEqual(
      new Date('2038-03-31T15:00:00.000Z'),
    );
  });

  it('mantém a hora local através do horário de verão', () => {
    const NY = 'America/New_York';
    // 12h em Nova York: 17h UTC no inverno, 16h UTC no verão (a partir de 11/03/2035).
    const anchor = new Date('2035-02-26T17:00:00.000Z');
    const end = cardAnchoredPeriodEnd(new Date('2035-04-01T16:00:00.000Z'), anchor, NY);
    expect(end).toEqual(new Date('2035-03-29T16:00:00.000Z'));
    expect(todayIn(NY, end)).toBe('2035-03-29');
  });
});

describe('cardCycleStart', () => {
  const SP = 'America/Sao_Paulo';
  const at = (iso: string) => new Date(`${iso}T15:00:00.000Z`);
  // Cobra dia 28; vencimento 31/03.
  const base = {
    anchor: at('2035-03-28'),
    paidUntil: at('2035-03-31'),
    timeZone: SP,
    stepMonths: 1,
  };

  it('em dia ou adiantado (Pix pago): o próprio início do período', () => {
    expect(
      cardCycleStart({ ...base, periodStart: at('2035-03-31'), now: at('2035-03-28') }),
    ).toEqual(at('2035-03-31'));
    const pix = { ...base, paidUntil: at('2035-05-15') };
    expect(
      cardCycleStart({ ...pix, periodStart: at('2035-05-15'), now: at('2035-04-28') }),
    ).toEqual(at('2035-05-15'));
  });

  it('recycling que passa depois do vencimento, antes da próxima recorrência: o vencimento', () => {
    expect(
      cardCycleStart({ ...base, periodStart: at('2035-04-05'), now: at('2035-04-05') }),
    ).toEqual(at('2035-03-31'));
  });

  it('preapproval criado no atraso (agora + 10 min): agora', () => {
    const now = new Date('2035-04-10T15:10:00.000Z');
    expect(
      cardCycleStart({
        ...base,
        anchor: now,
        periodStart: now,
        now,
      }),
    ).toEqual(now);
  });

  it('cartão retomado meses depois do vencimento: agora', () => {
    expect(
      cardCycleStart({ ...base, periodStart: at('2035-07-28'), now: at('2035-07-28') }),
    ).toEqual(at('2035-07-28'));
  });
});
