import type { SearchPlan, SearchResult, SearchRoomType } from '@/modules/booking/public-search';
import { publicGuests } from '@/modules/public-hotel/stay';

/** O que o carrinho precisa contar para a planta: unidade e datas de cada item. */
export interface CartRoom {
  roomTypeId: string;
  roomId?: string | undefined;
  checkIn: string;
  checkOut: string;
}

export interface StayDates {
  checkIn: string;
  checkOut: string;
}

/** A busca que o mapa mostra: datas e pessoas por quarto. */
export interface MapStay extends StayDates {
  guests: number;
  children?: number;
}

export type RoomChoiceReason =
  'no-search' | 'searching' | 'other-search' | 'in-cart' | 'cart-full' | 'taken' | 'min-stay';

export type RoomChoice =
  | {
      ok: true;
      type: SearchRoomType;
      plan: SearchPlan;
      /** Ausente nos tipos em que o hotel define o número do apartamento. */
      unit?: { roomId: string; name: string };
    }
  | { ok: false; reason: RoomChoiceReason; message: string };

const overlaps = (a: StayDates, b: StayDates) => a.checkIn < b.checkOut && b.checkIn < a.checkOut;

/** Unidades do carrinho com estadia que cruza as datas mostradas no mapa. */
export function roomIdsInCart(cart: readonly CartRoom[], stay: StayDates): Set<string> {
  return new Set(
    cart.flatMap((item) => (item.roomId && overlaps(item, stay) ? [item.roomId] : [])),
  );
}

function refuse(reason: RoomChoiceReason, message: string): RoomChoice {
  return { ok: false, reason, message };
}

/**
 * O apartamento escolhido na planta, achado na busca atual do hóspede, com a tarifa padrão
 * (a primeira pública) e as datas e pessoas da busca. Nos tipos em que o hóspede escolhe a
 * unidade, a unidade precisa estar livre na busca e vai junto; nos outros, entra o TIPO e o
 * hotel define o número na chegada. Recusa, com a frase para o hóspede, o que não daria a
 * reserva pedida.
 */
export function chooseRoomFromSearch(args: {
  result: SearchResult | null;
  searching: boolean;
  stay: MapStay;
  cart: readonly CartRoom[];
  maxStays: number;
  room: { roomId: string; roomTypeId: string };
}): RoomChoice {
  const { result, searching, stay, cart, maxStays, room } = args;
  if (searching) {
    return refuse('searching', 'Estamos buscando os quartos livres. Tente de novo em instantes.');
  }
  if (!result) {
    return refuse(
      'no-search',
      'Escolha as datas e o número de pessoas aqui para reservar o apartamento do mapa.',
    );
  }
  if (
    result.checkIn !== stay.checkIn ||
    result.checkOut !== stay.checkOut ||
    publicGuests(result.adults + result.children) !== stay.guests ||
    (stay.children !== undefined && result.children !== stay.children)
  ) {
    return refuse(
      'other-search',
      'O mapa ainda mostra outra busca. Aguarde ele atualizar com a sua busca e tente de novo.',
    );
  }
  if (roomIdsInCart(cart, result).has(room.roomId)) {
    return refuse('in-cart', 'Este apartamento já está na sua reserva.');
  }
  if (cart.length >= maxStays) return refuse('cart-full', `Até ${maxStays} quartos por reserva.`);
  const taken = refuse(
    'taken',
    'Este apartamento não está mais livre para essas datas. Escolha outro no mapa ou na lista acima.',
  );
  const type = result.roomTypes.find((t) => t.roomTypeId === room.roomTypeId);
  if (!type) return taken;
  const unit = type.guestPicksUnit ? type.units?.find((u) => u.roomId === room.roomId) : undefined;
  if (type.guestPicksUnit && !unit) return taken;
  if (!type.guestPicksUnit) {
    const inCart = cart.filter((i) => i.roomTypeId === type.roomTypeId && overlaps(i, result));
    if (inCart.length >= type.available) {
      return refuse(
        'taken',
        'Todos os quartos livres deste tipo já estão na sua reserva. Escolha outro tipo no mapa ou na lista acima.',
      );
    }
  }
  const plan = type.plans[0];
  if (!plan) return taken;
  if (plan.minStayViolated) {
    return refuse('min-stay', `Estadia mínima de ${plan.minStay} noites nessas datas.`);
  }
  return unit ? { ok: true, type, plan, unit } : { ok: true, type, plan };
}
