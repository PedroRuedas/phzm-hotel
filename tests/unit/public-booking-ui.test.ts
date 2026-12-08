import { describe, expect, it } from 'vitest';

import {
  clockSkew,
  formatRemaining,
  remainingMs,
} from '@/app/(public-booking)/reservar/[tenantSlug]/_lib/clock';
import { reservationFailure } from '@/app/(public-booking)/reservar/[tenantSlug]/_lib/errors';
import { holdUntilLabel } from '@/app/(public-booking)/reservar/[tenantSlug]/_lib/format';
import { reservationState } from '@/app/(public-booking)/reservar/[tenantSlug]/_lib/reservation-state';
import { RoomUnavailableError } from '@/modules/reservations/occupancy';
import { ReservationConflictError } from '@/modules/reservations/shared';
import { RateLimitedError } from '@/server/security/rate-limit';

describe('relógio da contagem regressiva', () => {
  it('skew = hora do servidor menos a do navegador', () => {
    const client = Date.parse('2034-01-05T15:30:00.000Z');
    // Navegador 2 min atrasado.
    expect(clockSkew('2034-01-05T15:32:00.000Z', client)).toBe(120_000);
    // Navegador 5 s adiantado.
    expect(clockSkew('2034-01-05T15:29:55.000Z', client)).toBe(-5_000);
  });

  it('tempo restante pelo relógio do servidor, nunca negativo', () => {
    const until = '2034-01-05T16:00:00.000Z';
    const client = Date.parse('2034-01-05T15:30:00.000Z');
    expect(remainingMs(until, client, 0)).toBe(30 * 60_000);
    // Navegador 2 min atrasado: faltam 28 min de verdade, não 30.
    expect(remainingMs(until, client, 120_000)).toBe(28 * 60_000);
    // Navegador adiantado 1 h: o prazo não "acabou" no navegador antes da hora.
    expect(remainingMs(until, client + 3_600_000, -3_600_000)).toBe(30 * 60_000);
    expect(remainingMs(until, client, 31 * 60_000)).toBe(0);
  });

  it('formata minutos e segundos, com horas quando passa de 1 h', () => {
    expect(formatRemaining(29 * 60_000 + 58_000)).toBe('29:58');
    expect(formatRemaining(5_000)).toBe('0:05');
    expect(formatRemaining(0)).toBe('0:00');
    expect(formatRemaining(2 * 3_600_000 + 61_000)).toBe('2:01:01');
    // Fração de segundo não arredonda para cima.
    expect(formatRemaining(1_999)).toBe('0:01');
  });
});

describe('holdUntilLabel', () => {
  it('hora do prazo no fuso do hotel, igual no servidor e no navegador', () => {
    expect(holdUntilLabel('2034-01-05T17:40:00.000Z', 'America/Sao_Paulo')).toBe('14:40');
    expect(holdUntilLabel('2034-01-05T17:40:00.000Z', 'America/Manaus')).toBe('13:40');
    expect(holdUntilLabel('2034-01-05T02:05:00.000Z', 'America/Sao_Paulo')).toBe('23:05');
  });
});

describe('reservationFailure', () => {
  it('conflito de gravação simultânea vira mensagem em português para tentar de novo', () => {
    expect(reservationFailure(new ReservationConflictError())).toEqual({
      ok: false,
      error: 'Muita gente reservando agora; tente de novo.',
    });
  });

  it('quarto tomado manda buscar de novo; limite passa a mensagem; desconhecido → null', () => {
    const taken = reservationFailure(
      new RoomUnavailableError('x', '2034-01-01' as never, '2034-01-02' as never),
    );
    expect(taken).toMatchObject({ ok: false, stale: true });
    expect(taken!.error).toMatch(/^Quarto ocupado nessas datas\./);
    expect(reservationFailure(new RateLimitedError(60))).toEqual({
      ok: false,
      error: 'Muitas tentativas. Tente novamente em alguns minutos.',
    });
    expect(reservationFailure(new Error('boom'))).toBeNull();
  });
});

describe('estado da reserva na página do hóspede', () => {
  it('cada status tem título e selo próprios, sem confundir não comparecimento com cancelamento', () => {
    expect(reservationState('NO_SHOW')).toMatchObject({
      title: 'Não comparecimento',
      badge: 'Não comparecimento',
      tone: 'ended',
    });
    expect(reservationState('NO_SHOW').lead).toMatch(/não fez o check-in/);
    expect(reservationState('NO_SHOW').lead).toMatch(/sinal fica com o hotel/);
    expect(reservationState('NO_SHOW').lead).toMatch(/política de cancelamento/);
    expect(reservationState('CANCELLED')).toMatchObject({
      title: 'Reserva cancelada',
      badge: 'Cancelada',
    });
    expect(reservationState('CHECKED_IN')).toMatchObject({
      title: 'Boa estadia',
      badge: 'Hospedado',
      tone: 'ok',
    });
    expect(reservationState('CHECKED_OUT')).toMatchObject({
      title: 'Estadia concluída',
      badge: 'Concluída',
      tone: 'ended',
    });
    expect(reservationState('CONFIRMED')).toMatchObject({
      title: 'Reserva confirmada',
      badge: 'Confirmada',
    });
    expect(reservationState('PENDING')).toMatchObject({ badge: 'Aguardando o sinal' });
    expect(reservationState('EXPIRED')).toMatchObject({ title: 'O prazo acabou' });
  });
});
