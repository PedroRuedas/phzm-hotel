import { describe, expect, it } from 'vitest';

import type { LocalDate } from '@/lib/dates';
import { renderIcs } from '@/modules/ical/export';
import { parseIcal } from '@/modules/ical/parse';

const STAMP = new Date('2034-02-01T15:04:05Z');
const d = (s: string) => s as LocalDate;

describe('renderIcs', () => {
  it('escreve o calendário com CRLF, datas inteiras e sem dados pessoais', () => {
    const ics = renderIcs(
      [{ uid: 'occ-1@phzm', startDate: d('2034-03-10'), endDate: d('2034-03-13') }],
      STAMP,
    );
    expect(ics.split('\r\n')).toEqual([
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Phzm Hotel//iCal//PT-BR',
      'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH',
      'BEGIN:VEVENT',
      'UID:occ-1@phzm',
      'DTSTAMP:20340201T150405Z',
      'DTSTART;VALUE=DATE:20340310',
      'DTEND;VALUE=DATE:20340313',
      'SUMMARY:Indisponível',
      'END:VEVENT',
      'END:VCALENDAR',
      '',
    ]);
  });

  it('sem eventos: calendário válido e vazio', () => {
    const ics = renderIcs([], STAMP);
    expect(parseIcal(ics, { timezone: 'America/Sao_Paulo', today: d('2034-01-01') })).toEqual([]);
  });

  it('dobra linhas acima de 75 bytes sem perder nada', () => {
    const uid = `${'x'.repeat(150)}@phzm`;
    const ics = renderIcs([{ uid, startDate: d('2034-03-10'), endDate: d('2034-03-11') }], STAMP);
    for (const line of ics.split('\r\n')) {
      expect(Buffer.byteLength(line, 'utf8')).toBeLessThanOrEqual(75);
    }
    expect(ics).toContain('\r\n x');
    const [event] = parseIcal(ics, { timezone: 'America/Sao_Paulo', today: d('2034-01-01') });
    expect(event).toEqual({
      uid,
      startDate: '2034-03-10',
      endDate: '2034-03-11',
      cancelled: false,
    });
  });
});
