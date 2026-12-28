import { describe, expect, it } from 'vitest';

import { chooseReminder } from '@/modules/messages/reminders';

const NOW = new Date('2034-02-08T13:05:00.000Z');
const HOUR = 3_600_000;
const FAR = new Date('2034-02-14T03:00:00.000Z');

function link(hoursAgo: number, expiresAt: Date = FAR) {
  return { issuedAt: new Date(NOW.getTime() - hoursAgo * HOUR), expiresAt };
}

describe('chooseReminder', () => {
  it('ficha completa: lembrete de chegada', () => {
    expect(
      chooseReminder({ fichaComplete: true, precheckinSubmitted: false, link: null, now: NOW }),
    ).toBe('lembrete_checkin');
  });

  it('pré-check-in já enviado: lembrete de chegada, mesmo com a ficha incompleta', () => {
    expect(
      chooseReminder({
        fichaComplete: false,
        precheckinSubmitted: true,
        link: link(200),
        now: NOW,
      }),
    ).toBe('lembrete_checkin');
  });

  it('link vigente emitido há 71 h: usa o link que existe (sem girar)', () => {
    expect(
      chooseReminder({
        fichaComplete: false,
        precheckinSubmitted: false,
        link: link(71),
        now: NOW,
      }),
    ).toBe('pre_checkin_existing');
  });

  it('link emitido há 73 h: link novo', () => {
    expect(
      chooseReminder({
        fichaComplete: false,
        precheckinSubmitted: false,
        link: link(73),
        now: NOW,
      }),
    ).toBe('pre_checkin_new');
  });

  it('link vencido: link novo, mesmo emitido há pouco', () => {
    expect(
      chooseReminder({
        fichaComplete: false,
        precheckinSubmitted: false,
        link: link(1, new Date(NOW.getTime() - 1)),
        now: NOW,
      }),
    ).toBe('pre_checkin_new');
  });

  it('sem link e ficha incompleta: link novo', () => {
    expect(
      chooseReminder({ fichaComplete: false, precheckinSubmitted: false, link: null, now: NOW }),
    ).toBe('pre_checkin_new');
  });
});
