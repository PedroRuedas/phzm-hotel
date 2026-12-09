import type { SearchPlan, SearchResult, SearchRoomType } from '@/modules/booking/public-search';

/** O que o carrinho precisa contar para a planta: unidade e datas de cada item. */
export interface CartRoom {
  roomId?: string | undefined;
  checkIn: string;
  checkOut: string;
}

export interface StayDates {
  checkIn: string;
  checkOut: string;
}

export type RoomChoiceReason =
  'no-search' | 'searching' | 'other-dates' | 'in-cart' | 'cart-full' | 'taken' | 'min-stay';

export type RoomChoice =
  | {
      ok: true;
      type: SearchRoomType;
      plan: SearchPlan;
      unit: { roomId: string; name: string };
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
 * O apartamento escolhido na planta, achado na busca atual do hóspede: o tipo que tem a
 * unidade livre (só tipos em que o hóspede escolhe a unidade), a tarifa padrão (a primeira
 * pública) e as datas da busca. Recusa, com a frase para o hóspede, o que não daria a
 * reserva daquele apartamento naquelas datas.
 */
export function chooseRoomFromSearch(args: {
  result: SearchResult | null;
  searching: boolean;
  stay: StayDates;
  cart: readonly CartRoom[];
  maxStays: number;
  roomId: string;
}): RoomChoice {
  const { result, searching, stay, cart, maxStays, roomId } = args;
  if (!result) {
    return searching
      ? refuse('searching', 'Estamos buscando os quartos livres. Tente de novo em instantes.')
      : refuse(
          'no-search',
          'Escolha as datas e o número de pessoas aqui para reservar o apartamento do mapa.',
        );
  }
  if (result.checkIn !== stay.checkIn || result.checkOut !== stay.checkOut) {
    return refuse(
      'other-dates',
      'O mapa ainda mostra outras datas. Aguarde ele atualizar com a sua busca e tente de novo.',
    );
  }
  if (roomIdsInCart(cart, result).has(roomId)) {
    return refuse('in-cart', 'Este apartamento já está na sua reserva.');
  }
  if (cart.length >= maxStays) return refuse('cart-full', `Até ${maxStays} quartos por reserva.`);
  for (const type of result.roomTypes) {
    const unit = type.guestPicksUnit ? type.units?.find((u) => u.roomId === roomId) : undefined;
    if (!unit) continue;
    const plan = type.plans[0];
    if (!plan) break;
    if (plan.minStayViolated) {
      return refuse('min-stay', `Estadia mínima de ${plan.minStay} noites nessas datas.`);
    }
    return { ok: true, type, plan, unit };
  }
  return refuse(
    'taken',
    'Este apartamento não está mais livre para essas datas. Escolha outro no mapa ou na lista acima.',
  );
}
