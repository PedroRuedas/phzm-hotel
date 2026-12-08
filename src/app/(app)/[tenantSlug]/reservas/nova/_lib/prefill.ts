/**
 * `?quarto=&de=&ate=` vindos do mapa (arrastar uma faixa vazia). Cada valor inválido é
 * ignorado, nunca lança: a tela abre com o que der para aproveitar e o resto no padrão
 * (hoje, uma noite, sem quarto).
 */
import { z } from 'zod';

import { addDays, type LocalDate } from '@/lib/dates';
import { localDate } from '@/modules/reservations/shared';

export interface NewReservationPrefill {
  roomId?: string;
  roomTypeId?: string;
  checkIn: LocalDate;
  checkOut: LocalDate;
}

type RawQuery = Record<string, string | string[] | undefined>;

const query = z.object({
  quarto: z.uuid().optional().catch(undefined),
  de: localDate.optional().catch(undefined),
  ate: localDate.optional().catch(undefined),
});

export function parseNewReservationQuery(
  raw: RawQuery,
  ctx: { today: LocalDate; rooms: ReadonlyArray<{ id: string; roomTypeId: string }> },
): NewReservationPrefill {
  const q = query.parse(raw);
  const room = q.quarto ? ctx.rooms.find((r) => r.id === q.quarto) : undefined;
  const prefill: NewReservationPrefill = {
    checkIn: ctx.today,
    checkOut: addDays(ctx.today, 1),
  };
  if (q.de && q.ate && q.ate > q.de) {
    prefill.checkIn = q.de;
    prefill.checkOut = q.ate;
  } else if (q.de && raw.ate === undefined) {
    prefill.checkIn = q.de;
    prefill.checkOut = addDays(q.de, 1);
  }
  return room ? { roomId: room.id, roomTypeId: room.roomTypeId, ...prefill } : prefill;
}
