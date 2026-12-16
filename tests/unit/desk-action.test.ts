import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { FormInputError } from '@/app/(app)/[tenantSlug]/_lib/settings-action';
import {
  readCheckOut,
  readDeskReservation,
  readPayment,
  translateDeskError,
} from '@/app/(app)/[tenantSlug]/reservas/_lib/desk-action';
import type { LocalDate } from '@/lib/dates';
import { RoomInactiveError, RoomUnavailableError } from '@/modules/reservations/occupancy';
import { MinStayError } from '@/modules/reservations/shared';
import { NotFoundError } from '@/server/auth/errors';

const ROOM = '0f0e0d0c-0b0a-4009-8008-070605040302';
const PLAN = '1f0e0d0c-0b0a-4009-8008-070605040302';

function form(entries: Record<string, string>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(entries)) f.set(k, v);
  return f;
}

const stay = (i: number) => ({
  [`stays.${i}.roomTypeId`]: 't',
  [`stays.${i}.roomId`]: ROOM,
  [`stays.${i}.ratePlanId`]: PLAN,
  [`stays.${i}.checkIn`]: '2030-01-10',
  [`stays.${i}.checkOut`]: '2030-01-12',
  [`stays.${i}.adults`]: '2',
  [`stays.${i}.children`]: '0',
});

describe('readDeskReservation', () => {
  it('normaliza o WhatsApp e lê as estadias na ordem', () => {
    const input = readDeskReservation(
      form({ 'guest.name': ' Ana ', 'guest.phone': '(11) 98765-4321', ...stay(0), ...stay(1) }),
    );
    expect(input.guest).toEqual({ name: 'Ana', phone: '+5511987654321', email: '' });
    expect(input.stays).toHaveLength(2);
    expect(input.stays[0]).toEqual({
      roomId: ROOM,
      ratePlanId: PLAN,
      checkIn: '2030-01-10',
      checkOut: '2030-01-12',
      adults: 2,
      children: 0,
    });
  });

  it('WhatsApp em branco fica ausente', () => {
    const input = readDeskReservation(
      form({ 'guest.name': 'Ana', 'guest.phone': ' ', ...stay(0) }),
    );
    expect(input.guest.phone).toBeUndefined();
  });

  it('nome em falta, WhatsApp inválido e quarto em falta viram erros por campo', () => {
    const entries = { 'guest.phone': '98765', ...stay(0), 'stays.0.roomId': '' };
    try {
      readDeskReservation(form(entries));
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(FormInputError);
      expect(Object.keys((error as FormInputError).fieldErrors).sort()).toEqual([
        'guest.name',
        'guest.phone',
        'stays.0.roomId',
      ]);
    }
  });
});

describe('readPayment', () => {
  it('reais viram centavos; zero é recusado', () => {
    expect(
      readPayment(
        form({ reservationId: ROOM, method: 'CASH', kind: 'BALANCE', amount: '1.234,50' }),
      ),
    ).toEqual({ reservationId: ROOM, method: 'CASH', kind: 'BALANCE', amount: 123450 });
    expect(() =>
      readPayment(form({ reservationId: ROOM, method: 'CASH', kind: 'BALANCE', amount: '0' })),
    ).toThrow(FormInputError);
  });
});

describe('readCheckOut', () => {
  it('sem os campos novos: cobra as noites e não há pendência', () => {
    expect(readCheckOut(form({ reservationId: ROOM }))).toEqual({
      reservationId: ROOM,
      chargeUnusedNights: true,
    });
  });

  it('"Não cobrar" e o motivo da pendência', () => {
    expect(
      readCheckOut(
        form({ reservationId: ROOM, chargeUnusedNights: 'nao', pendingReason: ' Empresa paga ' }),
      ),
    ).toEqual({ reservationId: ROOM, chargeUnusedNights: false, pendingReason: 'Empresa paga' });
  });

  it('motivo da pendência curto demais é erro no campo', () => {
    try {
      readCheckOut(form({ reservationId: ROOM, pendingReason: 'ok' }));
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(FormInputError);
      expect((error as FormInputError).fieldErrors).toEqual({
        pendingReason: 'Escreva o motivo da pendência, de 3 a 200 caracteres.',
      });
    }
  });
});

describe('translateDeskError', () => {
  it('estadia mínima: "nessas datas", na saída quando há uma estadia só', () => {
    expect(translateDeskError(new MinStayError(3), 1, [ROOM])).toEqual({
      ok: false,
      at: 1,
      error: 'Estadia mínima de 3 noites nessas datas.',
      fieldErrors: { 'stays.0.checkOut': 'Estadia mínima de 3 noites nessas datas.' },
    });
    expect(translateDeskError(new MinStayError(3), 1, [ROOM, PLAN]).fieldErrors).toBeUndefined();
  });

  it('quarto ocupado: a mensagem do mapa, no quarto da estadia certa', () => {
    const error = new RoomUnavailableError(
      ROOM,
      '2030-01-10' as LocalDate,
      '2030-01-12' as LocalDate,
    );
    expect(translateDeskError(error, 1, [PLAN, ROOM])).toEqual({
      ok: false,
      at: 1,
      error: 'Esse quarto já está ocupado nessas datas.',
      fieldErrors: { 'stays.1.roomId': 'Esse quarto já está ocupado nessas datas.' },
    });
  });

  it('quarto desativado: a frase do domínio, no quarto da estadia certa', () => {
    const message = 'Este quarto está desativado e não pode receber reservas ou bloqueios.';
    expect(translateDeskError(new RoomInactiveError(ROOM), 1, [ROOM, PLAN])).toEqual({
      ok: false,
      at: 1,
      error: message,
      fieldErrors: { 'stays.0.roomId': message },
    });
  });

  it('não encontrado: quarto ou plano sumiu, nunca a frase de reserva/bloqueio do mapa', () => {
    const result = translateDeskError(new NotFoundError(), 1, [ROOM]);
    expect(result).toEqual({
      ok: false,
      at: 1,
      error: 'Esse quarto ou plano não está mais disponível. Atualize a página.',
    });
    expect(result.error).not.toMatch(/bloqueio/);
    // Mensagem própria do domínio continua.
    expect(
      translateDeskError(new NotFoundError('Este tipo de quarto não tem plano de tarifa ativo.'), 1)
        .error,
    ).toBe('Este tipo de quarto não tem plano de tarifa ativo.');
  });

  it('erro do Zod em campo aninhado vira erro no caminho completo', () => {
    const parsed = z
      .object({ guest: z.object({ email: z.email() }) })
      .safeParse({ guest: { email: 'x' } });
    const result = translateDeskError(parsed.error, 1);
    expect(result.fieldErrors).toEqual({
      'guest.email': 'Informe um e-mail válido, como nome@exemplo.com.',
    });
  });
});
