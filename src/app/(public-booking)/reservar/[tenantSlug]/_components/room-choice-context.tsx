'use client';

import { createContext, useContext } from 'react';

import type { CartRoom, MapStay, RoomChoiceReason } from '../_lib/room-choice';

export type RoomChoiceOutcome =
  { ok: true } | { ok: false; reason: RoomChoiceReason; message: string };

/** O carrinho do `BookingFlow`, visto pela planta (que é renderizada dentro dele). */
export interface RoomChoiceApi {
  cart: readonly CartRoom[];
  cartFull: boolean;
  /**
   * Põe o apartamento no carrinho com a busca atual, como o seletor de unidade da lista (ou
   * só o tipo, quando o hotel define o número), e leva o foco ao carrinho. Sem busca, leva o
   * foco às datas. Devolve a recusa em pt-BR.
   */
  chooseRoom: (room: { roomId: string; roomTypeId: string }, stay: MapStay) => RoomChoiceOutcome;
  /** Leva o foco (e a rolagem) ao carrinho. */
  showCart: () => void;
}

export const RoomChoiceContext = createContext<RoomChoiceApi | null>(null);

export function useRoomChoice(): RoomChoiceApi | null {
  return useContext(RoomChoiceContext);
}
