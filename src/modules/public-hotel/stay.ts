import type { GuestCount } from '@/brands/floor-plan';
import { parseLocalDate, type LocalDate } from '@/lib/dates';

export const LAST_CHECK_IN = '9999-12-30';

export interface PublicStay {
  today: LocalDate;
  checkIn: LocalDate;
  checkOut: LocalDate;
  guests: GuestCount;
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

/** Pessoas por quarto que a vitrine precifica: 2 ou 3; qualquer outro número vira 1. */
export function publicGuests(guests: number | undefined): GuestCount {
  return guests === 2 || guests === 3 ? guests : 1;
}
