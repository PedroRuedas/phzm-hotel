import { describe, expect, it } from 'vitest';

import {
  checkInBlocker,
  checkOutBlocker,
  clockIn,
  lastNightRooms,
  noShowBlocker,
  type LifecycleFacts,
} from '@/modules/reservations/lifecycle';
import { cutNights } from '@/modules/reservations/price-breakdown';
import { parseLocalDate, todayIn } from '@/lib/dates';

const NY = 'America/New_York';

/** Fatos de uma reserva CONFIRMED em Nova York, calculados do instante como o serviço faz. */
function facts(now: Date, patch: Partial<LifecycleFacts> = {}): LifecycleFacts {
  return {
    status: 'CONFIRMED',
    firstCheckIn: parseLocalDate('2034-03-12'),
    lastCheckOut: parseLocalDate('2034-03-14'),
    today: todayIn(NY, now),
    time: clockIn(NY, now),
    noShowCutoffTime: '18:00',
    balance: 0,
    ...patch,
  };
}

describe('clockIn e "hoje" no fuso do hotel (horário de verão)', () => {
  it('em 12/03/2034 Nova York pula 02:00 para 03:00 (UTC-5 para UTC-4)', () => {
    // 06:59Z ainda é UTC-5 (01:59); 07:00Z já é UTC-4 (03:00): não existe 02:xx.
    expect(clockIn(NY, new Date('2034-03-12T06:59:00Z'))).toBe('01:59');
    expect(clockIn(NY, new Date('2034-03-12T07:00:00Z'))).toBe('03:00');
    // Depois da virada, o corte das 18:00 locais é 22:00Z.
    expect(clockIn(NY, new Date('2034-03-12T21:59:00Z'))).toBe('17:59');
    expect(clockIn(NY, new Date('2034-03-12T22:00:00Z'))).toBe('18:00');
  });

  it('o dia local não é o dia UTC perto da meia-noite', () => {
    expect(todayIn(NY, new Date('2034-03-12T03:59:00Z'))).toBe('2034-03-11');
    expect(todayIn(NY, new Date('2034-03-12T05:00:00Z'))).toBe('2034-03-12');
  });
});

describe('noShowBlocker no corte exato, atravessando o horário de verão', () => {
  it('17:59 recusa e 18:00 libera, antes da virada (UTC-5)', () => {
    // 11/03/2034, chegada marcada para o dia 11: 18:00 locais = 23:00Z.
    const early = new Date('2034-03-11T22:59:00Z');
    const on = new Date('2034-03-11T23:00:00Z');
    const base = {
      firstCheckIn: parseLocalDate('2034-03-11'),
      lastCheckOut: parseLocalDate('2034-03-13'),
    };
    expect(noShowBlocker(facts(early, base))?.message).toContain('a partir das 18:00 de 11/03');
    expect(noShowBlocker(facts(on, base))).toBeNull();
  });

  it('17:59 recusa e 18:00 libera, depois da virada (UTC-4)', () => {
    // 12/03/2034: 18:00 locais = 22:00Z (uma hora antes do que seria sem o horário de verão).
    const early = new Date('2034-03-12T21:59:00Z');
    const on = new Date('2034-03-12T22:00:00Z');
    expect(noShowBlocker(facts(early))?.message).toContain('a partir das 18:00 de 12/03');
    expect(noShowBlocker(facts(on))).toBeNull();
  });

  it('o dia seguinte ao previsto libera em qualquer hora', () => {
    expect(noShowBlocker(facts(new Date('2034-03-13T05:30:00Z')))).toBeNull();
  });
});

describe('checkInBlocker no dia local', () => {
  it('antes da chegada local recusa, mesmo com a data UTC já no dia', () => {
    // 12/03 03:30Z = 11/03 23:30 em Nova York (ainda UTC-5): o dia local é 11.
    const blocker = checkInBlocker(facts(new Date('2034-03-12T03:30:00Z')));
    expect(blocker?.message).toContain('a partir de 12/03');
  });

  it('na chegada local libera, e depois da última saída recusa', () => {
    expect(checkInBlocker(facts(new Date('2034-03-12T05:00:00Z')))).toBeNull();
    expect(checkInBlocker(facts(new Date('2034-03-14T16:00:00Z')))?.message).toContain(
      'já terminou',
    );
  });
});

describe('checkOutBlocker e o saldo', () => {
  const now = new Date('2034-03-13T15:00:00Z');
  const hosted = (balance: number) => facts(now, { status: 'CHECKED_IN', balance });

  it('com saldo a receber recusa e diz quanto falta', () => {
    const blocker = checkOutBlocker(hosted(1));
    expect(blocker?.message).toMatch(
      /^Falta receber R\$\s0,01\. Registre o pagamento ou peça ao gerente para liberar como pendência\.$/,
    );
  });

  it('saldo zero ou crédito do hóspede libera', () => {
    expect(checkOutBlocker(hosted(0))).toBeNull();
    expect(checkOutBlocker(hosted(-500))).toBeNull();
  });

  it('com pendência liberada pelo gerente, o saldo não bloqueia', () => {
    expect(checkOutBlocker(hosted(25000), { pending: true })).toBeNull();
  });

  it('o status vem antes do saldo', () => {
    expect(checkOutBlocker(facts(now, { balance: 100 }))?.message).toBe(
      'Faça o check-in antes do check-out.',
    );
  });
});

describe('cutNights: noites cortadas na saída antecipada', () => {
  const from = parseLocalDate('2034-02-12');

  it('formato atual: tira as noites a partir do dia e mantém o resto como estava', () => {
    const breakdown = [
      { date: '2034-02-10', price: 25000, extras: 0, discount: 0, total: 25000 },
      { date: '2034-02-11', price: 25000, extras: 0, discount: 0, total: 25000 },
      { date: '2034-02-12', price: 30000, extras: 0, discount: 0, total: 30000 },
      { date: '2034-02-13', price: 30000, extras: 0, discount: 0, total: 30000 },
    ];
    expect(cutNights(breakdown, from)).toEqual({ kept: breakdown.slice(0, 2), removed: 60000 });
  });

  it('formato curto antigo ({date, price})', () => {
    const breakdown = [
      { date: '2034-02-10', price: 20000 },
      { date: '2034-02-11', price: 20000 },
      { date: '2034-02-12', price: 21000 },
      { date: '2034-02-13', price: 22000 },
    ];
    expect(cutNights(breakdown, from)).toEqual({ kept: breakdown.slice(0, 2), removed: 43000 });
  });

  it('snapshot ilegível: null (não dá para saber o preço das noites)', () => {
    expect(cutNights({ nope: true }, from)).toBeNull();
    expect(cutNights([{ date: '2034-02-12' }], from)).toBeNull();
  });
});

describe('lastNightRooms: quartos que ficam sujos no check-out', () => {
  const stays = [
    { roomId: 'a', checkIn: parseLocalDate('2034-02-10'), checkOut: parseLocalDate('2034-02-12') },
    { roomId: 'b', checkIn: parseLocalDate('2034-02-12'), checkOut: parseLocalDate('2034-02-14') },
    { roomId: 'c', checkIn: parseLocalDate('2034-02-10'), checkOut: parseLocalDate('2034-02-14') },
  ];

  it('no dia da saída: os quartos da última noite', () => {
    expect(lastNightRooms(stays, parseLocalDate('2034-02-14'))).toEqual(['b', 'c']);
  });

  it('depois da saída marcada: ainda a última noite da reserva', () => {
    expect(lastNightRooms(stays, parseLocalDate('2034-02-20'))).toEqual(['b', 'c']);
  });

  it('saída antecipada: os quartos da noite anterior a hoje', () => {
    expect(lastNightRooms(stays, parseLocalDate('2034-02-11'))).toEqual(['a', 'c']);
  });

  it('saída no próprio dia da chegada: o quarto em que entrou hoje', () => {
    expect(lastNightRooms(stays, parseLocalDate('2034-02-10'))).toEqual(['a', 'c']);
  });
});
