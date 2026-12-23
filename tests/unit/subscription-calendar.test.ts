import { describe, expect, it } from 'vitest';

import { todayIn } from '@/lib/dates';
import { addCalendarMonths } from '@/modules/billing/subscription-sync';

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
