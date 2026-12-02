import { describe, expect, it } from 'vitest';

import { parseLocalDate as d } from '@/lib/dates';
import {
  InvalidStayError,
  quoteStay,
  type PriceRule,
  type PriceRuleKind,
  type QuoteInput,
} from '@/modules/rates/quote';

const roomType = {
  basePrice: 20000,
  baseOccupancy: 2,
  maxOccupancy: 4,
  extraAdultPrice: 5000,
  extraChildPrice: 2500,
};

let seq = 0;
function rule(
  kind: PriceRuleKind,
  over: Partial<Omit<PriceRule, 'kind'>> & { createdAt?: Date } = {},
): PriceRule {
  seq += 1;
  return {
    id: over.id ?? `r${seq}`,
    kind,
    startDate: null,
    endDate: null,
    weekdays: kind === 'WEEKEND' ? [5, 6] : [],
    amount: null,
    pctAdjust: null,
    minStay: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    ...over,
  };
}

function input(over: Partial<QuoteInput> & Pick<QuoteInput, 'checkIn' | 'checkOut'>): QuoteInput {
  return {
    roomType,
    ratePlan: { id: 'rp', discountPct: 0 },
    rules: [],
    holidays: [],
    adults: 2,
    children: 0,
    ...over,
  };
}

const weekend25k = rule('WEEKEND', { id: 'weekend', amount: 25000 });
const seasonPlus30 = rule('SEASON', {
  id: 'season',
  startDate: d('2026-12-01'),
  endDate: d('2027-02-28'),
  pctAdjust: 30,
});
const override31 = rule('DATE_OVERRIDE', {
  id: 'override',
  startDate: d('2026-12-31'),
  endDate: d('2026-12-31'),
  amount: 50000,
});
const carnaval = rule('HOLIDAY', { id: 'holiday', amount: 30000 });
const carnavalHolidays = [d('2026-02-16'), d('2026-02-17')];

type Row = {
  name: string;
  input: QuoteInput;
  dates: string[];
  bases: number[];
  ruleIds: (string | null)[];
  total: number;
};

const rows: Row[] = [
  {
    name: '2 noites de terça a quinta, sem regras',
    input: input({ checkIn: d('2026-12-01'), checkOut: d('2026-12-03') }),
    dates: ['2026-12-01', '2026-12-02'],
    bases: [20000, 20000],
    ruleIds: [null, null],
    total: 40000,
  },
  {
    name: 'sexta e sábado com WEEKEND de 25000',
    input: input({ checkIn: d('2026-12-04'), checkOut: d('2026-12-06'), rules: [weekend25k] }),
    dates: ['2026-12-04', '2026-12-05'],
    bases: [25000, 25000],
    ruleIds: ['weekend', 'weekend'],
    total: 50000,
  },
  {
    name: 'SEASON +30% vence o WEEKEND',
    input: input({
      checkIn: d('2026-12-04'),
      checkOut: d('2026-12-06'),
      rules: [weekend25k, seasonPlus30],
    }),
    dates: ['2026-12-04', '2026-12-05'],
    bases: [26000, 26000],
    ruleIds: ['season', 'season'],
    total: 52000,
  },
  {
    name: 'DATE_OVERRIDE em 31/12 vence a temporada',
    input: input({
      checkIn: d('2026-12-30'),
      checkOut: d('2027-01-01'),
      rules: [override31, seasonPlus30],
    }),
    dates: ['2026-12-30', '2026-12-31'],
    bases: [26000, 50000],
    ruleIds: ['season', 'override'],
    total: 76000,
  },
  {
    name: 'virada de ano: 30/12 → 02/01 dá 3 noites',
    input: input({ checkIn: d('2026-12-30'), checkOut: d('2027-01-02') }),
    dates: ['2026-12-30', '2026-12-31', '2027-01-01'],
    bases: [20000, 20000, 20000],
    ruleIds: [null, null, null],
    total: 60000,
  },
  {
    name: 'HOLIDAY no Carnaval 2026: véspera 15/02, 16/02 e 17/02 aplicam; 14/02 não',
    input: input({
      checkIn: d('2026-02-14'),
      checkOut: d('2026-02-18'),
      rules: [carnaval],
      holidays: carnavalHolidays,
    }),
    dates: ['2026-02-14', '2026-02-15', '2026-02-16', '2026-02-17'],
    bases: [20000, 30000, 30000, 30000],
    ruleIds: [null, 'holiday', 'holiday', 'holiday'],
    total: 110000,
  },
  {
    name: 'pctAdjust negativo (−20%)',
    input: input({
      checkIn: d('2026-12-01'),
      checkOut: d('2026-12-02'),
      rules: [
        rule('SEASON', {
          id: 'low',
          startDate: d('2026-12-01'),
          endDate: d('2026-12-01'),
          pctAdjust: -20,
        }),
      ],
    }),
    dates: ['2026-12-01'],
    bases: [16000],
    ruleIds: ['low'],
    total: 16000,
  },
  {
    name: 'regra cuja janela não cobre a noite é ignorada',
    input: input({
      checkIn: d('2026-12-04'),
      checkOut: d('2026-12-06'),
      rules: [
        rule('SEASON', {
          startDate: d('2027-01-01'),
          endDate: d('2027-01-31'),
          amount: 99999,
        }),
        rule('WEEKEND', {
          startDate: d('2026-12-05'),
          endDate: d('2026-12-31'),
          id: 'w-window',
          amount: 25000,
        }),
      ],
    }),
    dates: ['2026-12-04', '2026-12-05'],
    bases: [20000, 25000],
    ruleIds: [null, 'w-window'],
    total: 45000,
  },
  {
    name: 'WEEKEND com weekdays personalizados (só domingo)',
    input: input({
      checkIn: d('2026-12-05'),
      checkOut: d('2026-12-08'),
      rules: [rule('WEEKEND', { id: 'sun', weekdays: [0], amount: 15000 })],
    }),
    dates: ['2026-12-05', '2026-12-06', '2026-12-07'],
    bases: [20000, 15000, 20000],
    ruleIds: [null, 'sun', null],
    total: 55000,
  },
  {
    name: 'SEASON sem janela não se aplica',
    input: input({
      checkIn: d('2026-12-01'),
      checkOut: d('2026-12-02'),
      rules: [rule('SEASON', { amount: 99999 }), rule('DATE_OVERRIDE', { amount: 99999 })],
    }),
    dates: ['2026-12-01'],
    bases: [20000],
    ruleIds: [null],
    total: 20000,
  },
  {
    name: 'HOLIDAY com janela: fora da janela não aplica',
    input: input({
      checkIn: d('2026-02-15'),
      checkOut: d('2026-02-18'),
      rules: [
        rule('HOLIDAY', {
          id: 'h-window',
          startDate: d('2026-02-16'),
          endDate: d('2026-02-16'),
          amount: 30000,
        }),
      ],
      holidays: carnavalHolidays,
    }),
    dates: ['2026-02-15', '2026-02-16', '2026-02-17'],
    bases: [20000, 30000, 20000],
    ruleIds: [null, 'h-window', null],
    total: 70000,
  },
  {
    name: 'empate de duas SEASON: vence a criada por último',
    input: input({
      checkIn: d('2026-12-01'),
      checkOut: d('2026-12-02'),
      rules: [
        rule('SEASON', {
          id: 'newer',
          startDate: d('2026-12-01'),
          endDate: d('2026-12-31'),
          amount: 22000,
          createdAt: new Date('2026-06-01T00:00:00Z'),
        }),
        rule('SEASON', {
          id: 'older',
          startDate: d('2026-12-01'),
          endDate: d('2026-12-31'),
          amount: 21000,
          createdAt: new Date('2026-03-01T00:00:00Z'),
        }),
      ],
    }),
    dates: ['2026-12-01'],
    bases: [22000],
    ruleIds: ['newer'],
    total: 22000,
  },
];

describe('quoteStay: preço por noite', () => {
  it.each(rows)('$name', (row) => {
    const q = quoteStay(row.input);
    expect(q.nights.map((n) => n.date)).toEqual(row.dates);
    expect(q.nights.map((n) => n.base)).toEqual(row.bases);
    expect(q.nights.map((n) => n.ruleId)).toEqual(row.ruleIds);
    expect(q.total).toBe(row.total);
    expect(q.subtotal).toBe(row.total);
    expect(q.discount).toBe(0);
  });
});

describe('quoteStay: hóspedes extras', () => {
  it.each([
    { name: '3 adultos + 1 criança, base 2', adults: 3, children: 1, baseOcc: 2, extras: 7500 },
    { name: '2 adultos + 1 criança, base 3', adults: 2, children: 1, baseOcc: 3, extras: 0 },
    { name: '1 adulto + 2 crianças, base 2', adults: 1, children: 2, baseOcc: 2, extras: 2500 },
    { name: '4 adultos, base 2', adults: 4, children: 0, baseOcc: 2, extras: 10000 },
  ])('$name: extras $extras por noite', ({ adults, children, baseOcc, extras }) => {
    const q = quoteStay(
      input({
        checkIn: d('2026-12-04'),
        checkOut: d('2026-12-06'),
        roomType: { ...roomType, baseOccupancy: baseOcc },
        rules: [weekend25k],
        adults,
        children,
      }),
    );
    expect(q.nights.map((n) => n.extras)).toEqual([extras, extras]);
    // Regras não afetam os extras.
    expect(q.nights.map((n) => n.base)).toEqual([25000, 25000]);
    expect(q.total).toBe(2 * (25000 + extras));
  });
});

describe('quoteStay: desconto do plano', () => {
  it('discountPct 10 em 33333 arredonda half-up por noite (29999.7 → 30000)', () => {
    const q = quoteStay(
      input({
        checkIn: d('2026-12-01'),
        checkOut: d('2026-12-03'),
        roomType: { ...roomType, basePrice: 33333 },
        ratePlan: { id: 'rp', discountPct: 10 },
      }),
    );
    expect(q.nights.map((n) => n.total)).toEqual([30000, 30000]);
    expect(q.nights.map((n) => n.discount)).toEqual([3333, 3333]);
    expect(q.subtotal).toBe(66666);
    expect(q.discount).toBe(6666);
    expect(q.total).toBe(60000);
  });

  it('exatamente .5 arredonda para cima (pctAdjust e desconto)', () => {
    // 20001 × 50% = 10000.5 → 10001 (pctAdjust −50); 10001 × 95% = 9500.95 → 9501.
    const q = quoteStay(
      input({
        checkIn: d('2026-12-01'),
        checkOut: d('2026-12-02'),
        roomType: { ...roomType, basePrice: 20001 },
        ratePlan: { id: 'rp', discountPct: 5 },
        rules: [
          rule('SEASON', {
            startDate: d('2026-12-01'),
            endDate: d('2026-12-01'),
            pctAdjust: -50,
          }),
        ],
      }),
    );
    expect(q.nights[0]?.base).toBe(10001);
    expect(q.nights[0]?.total).toBe(9501);
    expect(q.nights[0]?.discount).toBe(500);
  });
});

describe('quoteStay: estadia mínima', () => {
  it('minStay 3 em uma noite de uma estadia de 2: violada, minStay 3', () => {
    const q = quoteStay(
      input({
        checkIn: d('2026-12-04'),
        checkOut: d('2026-12-06'),
        rules: [
          rule('DATE_OVERRIDE', {
            startDate: d('2026-12-05'),
            endDate: d('2026-12-05'),
            amount: 30000,
            minStay: 3,
          }),
        ],
      }),
    );
    expect(q.minStay).toBe(3);
    expect(q.minStayViolated).toBe(true);
  });

  it('sem regras, minStay é 1 e não é violada', () => {
    const q = quoteStay(input({ checkIn: d('2026-12-01'), checkOut: d('2026-12-02') }));
    expect(q.minStay).toBe(1);
    expect(q.minStayViolated).toBe(false);
  });

  it('minStay da regra perdedora não conta', () => {
    const q = quoteStay(
      input({
        checkIn: d('2026-12-04'),
        checkOut: d('2026-12-06'),
        rules: [rule('WEEKEND', { amount: 25000, minStay: 5 }), seasonPlus30],
      }),
    );
    expect(q.minStay).toBe(1);
    expect(q.minStayViolated).toBe(false);
  });
});

describe('quoteStay: estadias inválidas', () => {
  it.each([
    { name: 'checkOut == checkIn', checkOut: '2026-12-01', adults: 2, children: 0 },
    { name: 'checkOut < checkIn', checkOut: '2026-11-30', adults: 2, children: 0 },
    { name: 'ocupação acima do máximo', checkOut: '2026-12-02', adults: 3, children: 2 },
    { name: 'adults < 1', checkOut: '2026-12-02', adults: 0, children: 1 },
    { name: 'children < 0', checkOut: '2026-12-02', adults: 2, children: -1 },
    { name: 'adults não inteiro', checkOut: '2026-12-02', adults: 1.5, children: 0 },
    { name: 'children não inteiro', checkOut: '2026-12-02', adults: 1, children: 0.5 },
  ])('$name → InvalidStayError', ({ checkOut, adults, children }) => {
    expect(() =>
      quoteStay(input({ checkIn: d('2026-12-01'), checkOut: d(checkOut), adults, children })),
    ).toThrow(InvalidStayError);
  });

  it('ocupação exatamente no máximo é aceita', () => {
    expect(() =>
      quoteStay(
        input({ checkIn: d('2026-12-01'), checkOut: d('2026-12-02'), adults: 2, children: 2 }),
      ),
    ).not.toThrow();
  });
});
