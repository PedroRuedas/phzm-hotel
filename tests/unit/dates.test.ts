import { describe, expect, it } from 'vitest';

import {
  addDays,
  diffDays,
  eachNight,
  fromDbDate,
  parseLocalDate,
  startOfDayIn,
  todayIn,
  toDbDate,
  weekday,
} from '@/lib/dates';

const d = parseLocalDate;

function withTimezone(tz: string, fn: () => void) {
  const original = process.env.TZ;
  process.env.TZ = tz;
  try {
    fn();
  } finally {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  }
}

describe('parseLocalDate', () => {
  it('aceita datas válidas', () => {
    expect(parseLocalDate('2028-02-29')).toBe('2028-02-29');
  });

  it('recusa data inexistente ou formato inválido', () => {
    expect(() => parseLocalDate('2026-02-30')).toThrow(RangeError);
    expect(() => parseLocalDate('2026-02-29')).toThrow(RangeError);
    expect(() => parseLocalDate('2026-13-01')).toThrow(RangeError);
    expect(() => parseLocalDate('2026-1-01')).toThrow(RangeError);
    expect(() => parseLocalDate('2026-12-01T00:00')).toThrow(RangeError);
    expect(() => parseLocalDate('')).toThrow(RangeError);
    expect(() => parseLocalDate(' 2026-01-01')).toThrow(RangeError);
    expect(() => parseLocalDate('2026-1-5')).toThrow(RangeError);
    expect(() => parseLocalDate('2026-01-01\n')).toThrow(RangeError);
  });
});

describe('entradas inválidas nunca viram LocalDate', () => {
  it('addDays recusa n não inteiro, NaN, Infinity e resultado fora do intervalo', () => {
    const base = parseLocalDate('2026-12-02');
    expect(() => addDays(base, 0.5)).toThrow(RangeError);
    expect(() => addDays(base, NaN)).toThrow(RangeError);
    expect(() => addDays(base, Infinity)).toThrow(RangeError);
    expect(() => addDays(base, 1e12)).toThrow(RangeError);
  });

  it('fromDbDate recusa Date inválida', () => {
    expect(() => fromDbDate(new Date(NaN))).toThrow(RangeError);
  });

  it('todayIn recusa fuso inexistente', () => {
    expect(() => todayIn('Invalid/Zone', new Date('2026-12-02T00:00:00Z'))).toThrow(RangeError);
  });
});

describe('addDays / diffDays', () => {
  it('atravessa virada de ano e ano bissexto', () => {
    expect(addDays(d('2026-12-31'), 1)).toBe('2027-01-01');
    expect(addDays(d('2028-02-28'), 1)).toBe('2028-02-29');
    expect(addDays(d('2027-03-01'), -1)).toBe('2027-02-28');
    expect(addDays(d('2026-12-02'), 0)).toBe('2026-12-02');
  });

  it('diffDays é a diferença em dias, com sinal', () => {
    expect(diffDays(d('2026-12-30'), d('2027-01-02'))).toBe(3);
    expect(diffDays(d('2027-01-02'), d('2026-12-30'))).toBe(-3);
    expect(diffDays(d('2026-12-02'), d('2026-12-02'))).toBe(0);
  });
});

describe('eachNight', () => {
  it('lista as noites em [checkIn, checkOut)', () => {
    expect(eachNight(d('2026-12-30'), d('2027-01-02'))).toEqual([
      '2026-12-30',
      '2026-12-31',
      '2027-01-01',
    ]);
  });

  it('é vazio quando checkIn = checkOut ou checkOut < checkIn', () => {
    expect(eachNight(d('2026-12-02'), d('2026-12-02'))).toEqual([]);
    expect(eachNight(d('2026-12-03'), d('2026-12-02'))).toEqual([]);
  });
});

describe('weekday', () => {
  it('0 = domingo', () => {
    expect(weekday(d('2026-12-04'))).toBe(5);
    expect(weekday(d('2026-12-06'))).toBe(0);
    expect(weekday(d('2026-12-05'))).toBe(6);
  });
});

describe('todayIn', () => {
  it('usa o fuso do hotel, não o do servidor', () => {
    const now = new Date('2026-12-02T01:30:00Z');
    expect(todayIn('America/Sao_Paulo', now)).toBe('2026-12-01');
    expect(todayIn('Asia/Tokyo', now)).toBe('2026-12-02');
  });
});

describe('toDbDate / fromDbDate', () => {
  it('toDbDate é meia-noite UTC', () => {
    expect(toDbDate(d('2026-12-02')).toISOString()).toBe('2026-12-02T00:00:00.000Z');
  });

  it('ida e volta mantém a data com TZ=Asia/Tokyo', () => {
    withTimezone('Asia/Tokyo', () => {
      // Sanidade: neste TZ os getters locais divergem do UTC.
      expect(new Date('2026-12-02T23:00:00Z').getDate()).toBe(3);

      expect(fromDbDate(toDbDate(d('2026-12-02')))).toBe('2026-12-02');
      // Getter local daria 2026-12-03 para este instante.
      expect(fromDbDate(new Date('2026-12-02T23:00:00Z'))).toBe('2026-12-02');
      expect(addDays(d('2026-12-02'), 1)).toBe('2026-12-03');
      expect(weekday(d('2026-12-04'))).toBe(5);
    });
  });

  it('ida e volta mantém a data com TZ=America/Los_Angeles', () => {
    withTimezone('America/Los_Angeles', () => {
      // Sanidade: getDate() local de meia-noite UTC dá o dia anterior.
      expect(new Date('2026-12-02T00:00:00Z').getDate()).toBe(1);

      expect(fromDbDate(toDbDate(d('2026-12-02')))).toBe('2026-12-02');
      expect(weekday(d('2026-12-04'))).toBe(5);
    });
  });

  describe('startOfDayIn', () => {
    it('meia-noite no fuso do hotel, como instante UTC', () => {
      expect(startOfDayIn('America/Sao_Paulo', d('2034-05-01')).toISOString()).toBe(
        '2034-05-01T03:00:00.000Z',
      );
      expect(startOfDayIn('UTC', d('2034-05-01')).toISOString()).toBe('2034-05-01T00:00:00.000Z');
      expect(startOfDayIn('Asia/Tokyo', d('2034-05-01')).toISOString()).toBe(
        '2034-04-30T15:00:00.000Z',
      );
    });

    it('acompanha o horário de verão do fuso', () => {
      expect(startOfDayIn('America/New_York', d('2026-07-01')).toISOString()).toBe(
        '2026-07-01T04:00:00.000Z',
      );
      expect(startOfDayIn('America/New_York', d('2026-01-01')).toISOString()).toBe(
        '2026-01-01T05:00:00.000Z',
      );
    });
  });
});
