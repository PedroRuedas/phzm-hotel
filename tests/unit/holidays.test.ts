import { describe, expect, it } from 'vitest';

import { brazilianHolidays } from '@/modules/rates/holidays';

const dates = (year: number) => brazilianHolidays(year).map((h) => h.date as string);
const find = (year: number, name: string) => brazilianHolidays(year).find((h) => h.name === name);

describe('brazilianHolidays', () => {
  it('2026 tem 13 entradas, ordenadas por data', () => {
    const list = dates(2026);
    expect(list).toHaveLength(13);
    expect(list).toEqual([...list].sort());
  });

  it('inclui os feriados fixos de 2026', () => {
    const list = dates(2026);
    for (const d of [
      '2026-01-01',
      '2026-04-21',
      '2026-05-01',
      '2026-09-07',
      '2026-10-12',
      '2026-11-02',
      '2026-11-15',
      '2026-11-20',
      '2026-12-25',
    ]) {
      expect(list).toContain(d);
    }
  });

  it('2026: Páscoa 04-05, Sexta Santa 04-03, Carnaval 02-16/02-17, Corpus Christi 06-04', () => {
    expect(find(2026, 'Sexta-feira Santa')).toEqual({
      date: '2026-04-03',
      name: 'Sexta-feira Santa',
      optional: false,
    });
    const carnaval = brazilianHolidays(2026).filter((h) => h.name === 'Carnaval');
    expect(carnaval.map((h) => h.date)).toEqual(['2026-02-16', '2026-02-17']);
    expect(carnaval.every((h) => h.optional)).toBe(true);
    expect(find(2026, 'Corpus Christi')).toMatchObject({ date: '2026-06-04', optional: true });
  });

  it('2027: Páscoa 03-28 (Sexta Santa 03-26) e Carnaval 02-08/02-09', () => {
    expect(find(2027, 'Sexta-feira Santa')?.date).toBe('2027-03-26');
    const carnaval = brazilianHolidays(2027).filter((h) => h.name === 'Carnaval');
    expect(carnaval.map((h) => h.date)).toEqual(['2027-02-08', '2027-02-09']);
  });

  it.each([
    [2024, '2024-03-31'],
    [2025, '2025-04-20'],
    [2026, '2026-04-05'],
    [2027, '2027-03-28'],
    [2028, '2028-04-16'],
    [2030, '2030-04-21'],
  ])('Páscoa de %i é %s (Sexta Santa = Páscoa - 2 dias)', (year, easter) => {
    const goodFriday = find(year, 'Sexta-feira Santa')?.date as string;
    const diff = (Date.parse(easter) - Date.parse(goodFriday)) / 86_400_000;
    expect(diff).toBe(2);
  });

  it('Consciência Negra e fixos têm nomes em pt-BR e não são opcionais', () => {
    expect(find(2026, 'Dia Nacional de Zumbi e da Consciência Negra')).toEqual({
      date: '2026-11-20',
      name: 'Dia Nacional de Zumbi e da Consciência Negra',
      optional: false,
    });
    expect(find(2026, 'Tiradentes')?.optional).toBe(false);
  });

  it('recusa ano inválido', () => {
    expect(() => brazilianHolidays(2026.5)).toThrow(RangeError);
    expect(() => brazilianHolidays(1899)).toThrow(RangeError);
    expect(() => brazilianHolidays(2300)).toThrow(RangeError);
    expect(() => brazilianHolidays(Number.NaN)).toThrow(RangeError);
  });
});
