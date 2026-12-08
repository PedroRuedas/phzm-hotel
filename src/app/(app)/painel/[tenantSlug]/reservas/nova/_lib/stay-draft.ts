/**
 * Rascunho de uma estadia da nova reserva, no cliente. Funções puras: escolher tipo puxa o
 * primeiro quarto e o primeiro plano ativo; mudar a entrada para depois da saída empurra a
 * saída para o dia seguinte.
 */
import { addDays, parseLocalDate, type LocalDate } from '@/lib/dates';
import type { DeskRoomType } from '@/modules/reservations/desk-form';

export interface StayDraft {
  key: number;
  roomTypeId: string;
  roomId: string;
  ratePlanId: string;
  checkIn: string;
  checkOut: string;
  adults: number;
  children: number;
  /** Quarto escolhido pela tela (não pela pessoa): pode trocar sozinho por um livre. */
  autoRoom: boolean;
}

export function isDate(s: string): s is LocalDate {
  try {
    parseLocalDate(s);
    return true;
  } catch {
    return false;
  }
}

export function validRange(d: Pick<StayDraft, 'checkIn' | 'checkOut'>): boolean {
  return isDate(d.checkIn) && isDate(d.checkOut) && d.checkOut > d.checkIn;
}

/** Tipo novo: primeiro quarto ainda não usado em outra estadia, primeiro plano, adultos no teto. */
export function withType(
  draft: StayDraft,
  type: DeskRoomType,
  usedRoomIds: readonly string[] = [],
): StayDraft {
  const room = type.rooms.find((r) => !usedRoomIds.includes(r.id)) ?? type.rooms[0];
  return {
    ...draft,
    roomTypeId: type.id,
    roomId: room?.id ?? '',
    ratePlanId: type.plans[0]?.id ?? '',
    adults: Math.min(Math.max(draft.adults, 1), type.maxOccupancy),
    children: Math.min(draft.children, Math.max(type.maxOccupancy - 1, 0)),
    autoRoom: true,
  };
}

/** Entrada nova; se passar da saída, a saída vai para o dia seguinte. */
export function withCheckIn(draft: StayDraft, checkIn: string): StayDraft {
  const next = { ...draft, checkIn };
  if (isDate(checkIn) && (!isDate(draft.checkOut) || draft.checkOut <= checkIn)) {
    next.checkOut = addDays(checkIn, 1);
  }
  return next;
}

export function initialDraft(
  key: number,
  roomTypes: readonly DeskRoomType[],
  prefill: { roomId?: string; roomTypeId?: string; checkIn: string; checkOut: string },
): StayDraft {
  const type = roomTypes.find((t) => t.id === prefill.roomTypeId) ?? roomTypes[0]!;
  const base = withType(
    {
      key,
      roomTypeId: '',
      roomId: '',
      ratePlanId: '',
      checkIn: prefill.checkIn,
      checkOut: prefill.checkOut,
      adults: Math.min(2, type.maxOccupancy),
      children: 0,
      autoRoom: true,
    },
    type,
  );
  // Quarto vindo do mapa foi escolha da pessoa: não troca sozinho.
  return prefill.roomId ? { ...base, roomId: prefill.roomId, autoRoom: false } : base;
}

export type StayRange = Pick<StayDraft, 'roomId' | 'checkIn' | 'checkOut'>;

/** O mesmo quarto em outra estadia desta reserva, com noites em comum. */
export function clashes(draft: StayRange, others: readonly StayRange[]): boolean {
  return others.some(
    (o) => o.roomId === draft.roomId && o.checkIn < draft.checkOut && draft.checkIn < o.checkOut,
  );
}

/**
 * Próxima estadia: mesmas datas e tipo da última, num quarto ainda não usado na reserva
 * (se o tipo não tiver mais nenhum, o primeiro tipo que tiver).
 */
export function nextDraft(
  key: number,
  last: StayDraft,
  roomTypes: readonly DeskRoomType[],
  usedRoomIds: readonly string[],
): StayDraft {
  const current = roomTypes.find((t) => t.id === last.roomTypeId) ?? roomTypes[0]!;
  const hasFree = (t: DeskRoomType) => t.rooms.some((r) => !usedRoomIds.includes(r.id));
  const type = hasFree(current) ? current : (roomTypes.find(hasFree) ?? current);
  return withType({ ...last, key }, type, usedRoomIds);
}
