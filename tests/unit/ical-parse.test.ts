import { describe, expect, it } from 'vitest';

import type { LocalDate } from '@/lib/dates';
import { IcalParseError, parseIcal } from '@/modules/ical/parse';

const TZ = 'America/Sao_Paulo';
const TODAY = '2027-01-01' as LocalDate;
const opts = { timezone: TZ, today: TODAY };

function cal(...events: string[]): string {
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', ...events, 'END:VCALENDAR', ''].join('\r\n');
}

function ev(...lines: string[]): string {
  return ['BEGIN:VEVENT', ...lines, 'END:VEVENT'].join('\r\n');
}

describe('parseIcal', () => {
  it('desdobra linhas continuadas (CRLF + espaço/tab)', () => {
    const body = cal(
      ev('UID:abc-', ' def\t', '\tghi', 'DTSTART;VALUE=DATE:20270110', 'DTEND;VALUE=DATE:20270113'),
    );
    expect(parseIcal(body, opts)[0]!.uid).toBe('abc-def\tghi');
  });

  it('VALUE=DATE: 20270110–20270113 → 2027-01-10..2027-01-13', () => {
    const body = cal(ev('UID:a', 'DTSTART;VALUE=DATE:20270110', 'DTEND;VALUE=DATE:20270113'));
    expect(parseIcal(body, opts)).toEqual([
      { uid: 'a', startDate: '2027-01-10', endDate: '2027-01-13', cancelled: false },
    ]);
  });

  it('aceita também LF puro', () => {
    const body = cal(ev('UID:a', 'DTSTART:20270110', 'DTEND:20270111')).replaceAll('\r\n', '\n');
    expect(parseIcal(body, opts)).toHaveLength(1);
  });

  it('data-hora UTC 20270110T030000Z em America/Sao_Paulo → 2027-01-10 (00:00 local)', () => {
    const body = cal(ev('UID:a', 'DTSTART:20270110T030000Z', 'DTEND:20270112T150000Z'));
    expect(parseIcal(body, opts)[0]).toMatchObject({
      startDate: '2027-01-10',
      endDate: '2027-01-12',
    });
  });

  it('data-hora UTC que cai no dia anterior no fuso do hotel', () => {
    const body = cal(ev('UID:a', 'DTSTART:20270110T020000Z', 'DTEND:20270112T020000Z'));
    expect(parseIcal(body, opts)[0]).toMatchObject({
      startDate: '2027-01-09',
      endDate: '2027-01-11',
    });
  });

  it('DTSTART;TZID=America/Sao_Paulo:20270110T140000 → 2027-01-10', () => {
    const body = cal(
      ev(
        'UID:a',
        'DTSTART;TZID=America/Sao_Paulo:20270110T140000',
        'DTEND;TZID=America/Sao_Paulo:20270113T110000',
      ),
    );
    expect(parseIcal(body, opts)[0]).toMatchObject({
      startDate: '2027-01-10',
      endDate: '2027-01-13',
    });
  });

  it('TZID de outro fuso é convertido para o fuso do hotel', () => {
    // 23:30 em Lisboa (UTC+0 em janeiro) = 20:30 em São Paulo do mesmo dia; 02:00 do dia 11
    // em Lisboa = 23:00 do dia 10 em São Paulo.
    const body = cal(
      ev(
        'UID:a',
        'DTSTART;TZID=Europe/Lisbon:20270110T233000',
        'DTEND;TZID=Europe/Lisbon:20270113T020000',
      ),
    );
    expect(parseIcal(body, opts)[0]).toMatchObject({
      startDate: '2027-01-10',
      endDate: '2027-01-12',
    });
  });

  it('data-hora sem fuso (flutuante) usa o fuso do hotel', () => {
    const body = cal(ev('UID:a', 'DTSTART:20270110T000000', 'DTEND:20270112T000000'));
    expect(parseIcal(body, opts)[0]).toMatchObject({
      startDate: '2027-01-10',
      endDate: '2027-01-12',
    });
  });

  it('DTEND à meia-noite local conta como o próprio dia (exclusivo)', () => {
    const body = cal(
      ev(
        'UID:a',
        'DTSTART;TZID=America/Sao_Paulo:20270110T000000',
        'DTEND;TZID=America/Sao_Paulo:20270111T000000',
      ),
    );
    expect(parseIcal(body, opts)[0]).toMatchObject({
      startDate: '2027-01-10',
      endDate: '2027-01-11',
    });
  });

  it('sem DTEND → uma noite', () => {
    const body = cal(ev('UID:a', 'DTSTART;VALUE=DATE:20270110'));
    expect(parseIcal(body, opts)[0]).toMatchObject({
      startDate: '2027-01-10',
      endDate: '2027-01-11',
    });
  });

  it('DTEND <= DTSTART é ignorado', () => {
    const body = cal(
      ev('UID:a', 'DTSTART;VALUE=DATE:20270110', 'DTEND;VALUE=DATE:20270110'),
      ev('UID:b', 'DTSTART;VALUE=DATE:20270110', 'DTEND;VALUE=DATE:20270109'),
    );
    expect(parseIcal(body, opts)).toEqual([]);
  });

  it('evento sem DTSTART ou com data inválida é ignorado', () => {
    const body = cal(
      ev('UID:a', 'DTEND;VALUE=DATE:20270110'),
      ev('UID:b', 'DTSTART;VALUE=DATE:20270230', 'DTEND;VALUE=DATE:20270301'),
      ev('UID:c', 'DTSTART;VALUE=DATE:lixo'),
    );
    expect(parseIcal(body, opts)).toEqual([]);
  });

  it('evento que termina antes de hoje é ignorado, um que termina hoje também, um que termina amanhã entra', () => {
    const body = cal(
      ev('UID:passado', 'DTSTART;VALUE=DATE:20261220', 'DTEND;VALUE=DATE:20261225'),
      ev('UID:hoje', 'DTSTART;VALUE=DATE:20261230', 'DTEND;VALUE=DATE:20270101'),
      ev('UID:amanha', 'DTSTART;VALUE=DATE:20261231', 'DTEND;VALUE=DATE:20270102'),
    );
    expect(parseIcal(body, opts).map((e) => e.uid)).toEqual(['amanha']);
  });

  it('STATUS:CANCELLED → cancelled: true', () => {
    const body = cal(
      ev('UID:a', 'DTSTART;VALUE=DATE:20270110', 'DTEND;VALUE=DATE:20270111', 'STATUS:CANCELLED'),
    );
    expect(parseIcal(body, opts)[0]!.cancelled).toBe(true);
  });

  it('sem UID → uid = sha256 de "DTSTART|DTEND" e é estável entre chamadas', () => {
    const body = cal(ev('DTSTART;VALUE=DATE:20270110', 'DTEND;VALUE=DATE:20270111'));
    const [first] = parseIcal(body, opts);
    const [second] = parseIcal(body, opts);
    expect(first!.uid).toMatch(/^[0-9a-f]{64}$/);
    expect(second!.uid).toBe(first!.uid);
    const other = cal(ev('DTSTART;VALUE=DATE:20270110', 'DTEND;VALUE=DATE:20270112'));
    expect(parseIcal(other, opts)[0]!.uid).not.toBe(first!.uid);
  });

  it('UID repetido: vale a última ocorrência', () => {
    const body = cal(
      ev('UID:a', 'DTSTART;VALUE=DATE:20270110', 'DTEND;VALUE=DATE:20270111'),
      ev('UID:a', 'DTSTART;VALUE=DATE:20270115', 'DTEND;VALUE=DATE:20270117'),
    );
    expect(parseIcal(body, opts)).toEqual([
      { uid: 'a', startDate: '2027-01-15', endDate: '2027-01-17', cancelled: false },
    ]);
  });

  it('ignora componentes que não são VEVENT (VTIMEZONE, VALARM dentro do evento)', () => {
    const body = cal(
      'BEGIN:VTIMEZONE\r\nTZID:America/Sao_Paulo\r\nBEGIN:STANDARD\r\nDTSTART:19700101T000000\r\nEND:STANDARD\r\nEND:VTIMEZONE',
      ev(
        'UID:a',
        'DTSTART;VALUE=DATE:20270110',
        'DTEND;VALUE=DATE:20270111',
        'BEGIN:VALARM',
        'TRIGGER:-PT15M',
        'END:VALARM',
      ),
    );
    expect(parseIcal(body, opts)).toEqual([
      { uid: 'a', startDate: '2027-01-10', endDate: '2027-01-11', cancelled: false },
    ]);
  });

  it('corpo HTML → IcalParseError NOT_ICAL', () => {
    expect(() => parseIcal('<html><body>Erro 500</body></html>', opts)).toThrow(IcalParseError);
    try {
      parseIcal('', opts);
    } catch (error) {
      expect(error).toMatchObject({ code: 'NOT_ICAL' });
    }
  });

  it('VCALENDAR sem eventos → []', () => {
    expect(parseIcal(cal(), opts)).toEqual([]);
  });

  it('2 001 eventos → TOO_MANY_EVENTS', () => {
    const events = Array.from({ length: 2001 }, (_, i) =>
      ev(`UID:${i}`, 'DTSTART;VALUE=DATE:20270110', 'DTEND;VALUE=DATE:20270111'),
    );
    expect(() => parseIcal(cal(...events), opts)).toThrow(
      expect.objectContaining({ code: 'TOO_MANY_EVENTS' }),
    );
    expect(parseIcal(cal(...events.slice(0, 2000)), opts)).toHaveLength(2000);
  });

  it('calendário no formato do Booking', () => {
    const body = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Booking.com//Booking.com Calendar Export//EN',
      'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH',
      'BEGIN:VEVENT',
      'DTSTAMP:20261201T120000Z',
      'UID:3f1c9a27b0d8@booking.com',
      'DTSTART;VALUE=DATE:20270110',
      'DTEND;VALUE=DATE:20270113',
      'SUMMARY:CLOSED - Not available',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'DTSTAMP:20261201T120000Z',
      'UID:8a2b11cc4e90@booking.com',
      'DTSTART;VALUE=DATE:20270201',
      'DTEND;VALUE=DATE:20270203',
      'SUMMARY:CLOSED - Not available',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    expect(parseIcal(body, opts)).toEqual([
      {
        uid: '3f1c9a27b0d8@booking.com',
        startDate: '2027-01-10',
        endDate: '2027-01-13',
        cancelled: false,
      },
      {
        uid: '8a2b11cc4e90@booking.com',
        startDate: '2027-02-01',
        endDate: '2027-02-03',
        cancelled: false,
      },
    ]);
  });

  it('calendário no formato do Airbnb', () => {
    const body = [
      'BEGIN:VCALENDAR',
      'PRODID;X-RICAL-TZSOURCE=TZINFO:-//Airbnb Inc//Hosting Calendar 1.0//EN',
      'CALSCALE:GREGORIAN',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'DTEND;VALUE=DATE:20270120',
      'DTSTART;VALUE=DATE:20270117',
      'UID:1418fb94e984-0f8a55a1b2c3d4e5f6a7b8c9d0e1f2a3@airbnb.com',
      'DESCRIPTION:Reservation URL: https://www.airbnb.com/hosting/reservations/details/HMABC123\\nPho',
      ' ne Number (Last 4 Digits): 1234',
      'SUMMARY:Reserved',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'DTEND;VALUE=DATE:20270301',
      'DTSTART;VALUE=DATE:20270225',
      'UID:7f3a2c1e5b6d-airbnb-blocked@airbnb.com',
      'SUMMARY:Airbnb (Not available)',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    expect(parseIcal(body, opts)).toEqual([
      {
        uid: '1418fb94e984-0f8a55a1b2c3d4e5f6a7b8c9d0e1f2a3@airbnb.com',
        startDate: '2027-01-17',
        endDate: '2027-01-20',
        cancelled: false,
      },
      {
        uid: '7f3a2c1e5b6d-airbnb-blocked@airbnb.com',
        startDate: '2027-02-25',
        endDate: '2027-03-01',
        cancelled: false,
      },
    ]);
  });
});
