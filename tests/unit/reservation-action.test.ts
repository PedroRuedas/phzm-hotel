import { describe, expect, it } from 'vitest';

import { translateReservationError } from '@/app/(app)/painel/[tenantSlug]/mapa/_lib/reservation-action';
import { translateDeskError } from '@/app/(app)/painel/[tenantSlug]/reservas/_lib/desk-action';
import { minStayMessage } from '@/app/(app)/painel/[tenantSlug]/reservas/_lib/messages';
import { MinStayError, ReservationConflictError } from '@/modules/reservations/shared';

describe('translateReservationError (mapa)', () => {
  it('estadia mínima: a mesma frase do balcão ("nessas datas"), via minStayMessage', () => {
    const result = translateReservationError(new MinStayError(3), 1);
    expect(result).toEqual({ ok: false, at: 1, error: minStayMessage(3) });
    expect(result.error).toBe('Estadia mínima de 3 noites nessas datas.');
    expect(result.error).toBe(translateDeskError(new MinStayError(3), 1, []).error);
  });

  it('conflito (deadlock ou timeout de transação já mapeados): "tente de novo"', () => {
    expect(translateReservationError(new ReservationConflictError(), 1).error).toMatch(
      /Tente de novo/,
    );
  });
});
