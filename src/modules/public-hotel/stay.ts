import { addDays, diffDays, parseLocalDate, type LocalDate } from '@/lib/dates';
import { MAX_NIGHTS } from '@/modules/reservations/shared';

// O motor também consulta os feriados até o dia seguinte ao checkout.
export const LAST_CHECK_IN = '9999-12-29';
export const LAST_CHECK_OUT = '9999-12-30';

export interface PublicStay {
  today: LocalDate;
  checkIn: LocalDate;
  checkOut: LocalDate;
  guests: number;
  children: number;
  nights: number;
}

export function parsePublicDate(value: string | undefined): LocalDate | undefined {
  if (!value || value.startsWith('0000')) return undefined;
  try {
    return parseLocalDate(value);
  } catch {
    return undefined;
  }
}

/** Datas da vitrine e da busca, com uma noite padrão e o mesmo limite da reserva. */
export function normalizePublicDates(
  query: { checkIn?: string | undefined; checkOut?: string | undefined },
  today: LocalDate,
  allowPast = false,
) {
  const start = parsePublicDate(query.checkIn);
  const checkIn = start && start <= LAST_CHECK_IN && (allowPast || start >= today) ? start : today;
  const end = parsePublicDate(query.checkOut);
  const checkOut =
    end && end > checkIn && end <= LAST_CHECK_OUT && diffDays(checkIn, end) <= MAX_NIGHTS
      ? end
      : addDays(checkIn, 1);
  return { checkIn, checkOut };
}

export function publicGuests(guests: number | undefined): number {
  return guests !== undefined && Number.isInteger(guests) && guests >= 1 && guests <= 40
    ? guests
    : 1;
}
