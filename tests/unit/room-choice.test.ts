import { describe, expect, it } from 'vitest';

import {
  chooseRoomFromSearch,
  roomIdsInCart,
} from '@/app/(public-booking)/reservar/[tenantSlug]/_lib/room-choice';
import type { LocalDate } from '@/lib/dates';
import type { SearchPlan, SearchResult, SearchRoomType } from '@/modules/booking/public-search';

const policy = { kind: 'FLEXIBLE', freeUntilDays: 1, refundPctAfter: 0 } as SearchPlan['policy'];
const plan = (ratePlanId: string, extra: Partial<SearchPlan> = {}): SearchPlan => ({
  ratePlanId,
  name: 'Tarifa padrão',
  total: 52000,
  nights: 2,
  minStay: 1,
  minStayViolated: false,
  policy,
  ...extra,
});
const type = (extra: Partial<SearchRoomType>): SearchRoomType => ({
  roomTypeId: 'luxo',
  name: 'Apto Luxo',
  description: null,
  photos: [],
  maxOccupancy: 3,
  available: 2,
  guestPicksUnit: true,
  units: [
    { roomId: 'r46', name: '46' },
    { roomId: 'r48', name: '48' },
  ],
  plans: [plan('luxo-padrao'), plan('luxo-outra')],
  ...extra,
});
const result: SearchResult = {
  checkIn: '2035-03-10' as LocalDate,
  checkOut: '2035-03-12' as LocalDate,
  adults: 2,
  children: 0,
  roomTypes: [
    type({
      roomTypeId: 'std',
      name: 'Apto Standard Simples',
      units: [{ roomId: 'r02', name: '02' }],
      available: 1,
      plans: [plan('std-padrao')],
    }),
    type({}),
  ],
};
const stay = { checkIn: '2035-03-10', checkOut: '2035-03-12', guests: 2 } as const;
const base = { result, searching: false, stay, cart: [], maxStays: 5 };
const luxo = (roomId: string) => ({ roomId, roomTypeId: 'luxo' });
const item = (
  roomTypeId: string,
  roomId?: string,
  checkIn = '2035-03-10',
  checkOut = '2035-03-12',
) => ({
  roomTypeId,
  ...(roomId ? { roomId } : {}),
  checkIn,
  checkOut,
});

describe('apartamento escolhido na planta → item do carrinho', () => {
  it('acha o tipo, a tarifa padrão (a primeira) e a unidade do apartamento na busca atual', () => {
    expect(chooseRoomFromSearch({ ...base, room: luxo('r48') })).toEqual({
      ok: true,
      type: result.roomTypes[1],
      plan: result.roomTypes[1]!.plans[0],
      unit: { roomId: 'r48', name: '48' },
    });
  });

  it('sem busca feita: pede as datas e as pessoas (o aviso sai na busca)', () => {
    const outcome = chooseRoomFromSearch({ ...base, result: null, room: luxo('r48') });
    expect(outcome).toMatchObject({ ok: false, reason: 'no-search' });
    expect(!outcome.ok && outcome.message).toMatch(/datas e o número de pessoas/);
  });

  it('busca em andamento, com ou sem resultado anterior: pede para aguardar', () => {
    for (const current of [null, result]) {
      const outcome = chooseRoomFromSearch({
        ...base,
        result: current,
        searching: true,
        room: luxo('r48'),
      });
      expect(outcome).toMatchObject({ ok: false, reason: 'searching' });
    }
  });

  it('mapa com outras datas ou outro número de pessoas que a busca: não adiciona', () => {
    for (const other of [
      { ...stay, checkIn: '2035-03-11' },
      { ...stay, guests: 3 },
    ]) {
      const outcome = chooseRoomFromSearch({ ...base, stay: other, room: luxo('r48') });
      expect(outcome).toMatchObject({ ok: false, reason: 'other-search' });
    }
    // Grupos maiores também precisam corresponder à ocupação exibida.
    const four = { ...result, adults: 4 };
    expect(
      chooseRoomFromSearch({
        ...base,
        result: four,
        stay: { ...stay, guests: 1 },
        room: luxo('r48'),
      }),
    ).toMatchObject({ ok: false, reason: 'other-search' });
  });

  it('apartamento que não está livre na busca (ocupado nesse meio-tempo): avisa', () => {
    const outcome = chooseRoomFromSearch({ ...base, room: luxo('r68') });
    expect(outcome).toMatchObject({ ok: false, reason: 'taken' });
    expect(!outcome.ok && outcome.message).toMatch(/não está mais livre/);
  });

  it('já no carrinho nas mesmas datas: não adiciona de novo', () => {
    const cart = [item('luxo', 'r48', '2035-03-11', '2035-03-13')];
    expect(chooseRoomFromSearch({ ...base, cart, room: luxo('r48') })).toMatchObject({
      ok: false,
      reason: 'in-cart',
    });
  });

  it('carrinho cheio: recusa com o motivo de sempre', () => {
    const cart = Array.from({ length: 5 }, (_, i) => item('std', `x${i}`));
    const outcome = chooseRoomFromSearch({ ...base, cart, room: luxo('r48') });
    expect(outcome).toMatchObject({ ok: false, reason: 'cart-full' });
    expect(!outcome.ok && outcome.message).toBe('Até 5 quartos por reserva.');
  });

  it('estadia mínima da tarifa padrão violada: mostra a regra', () => {
    const minStay = {
      ...result,
      roomTypes: [type({ plans: [plan('p', { minStay: 3, minStayViolated: true })] })],
    };
    const outcome = chooseRoomFromSearch({ ...base, result: minStay, room: luxo('r46') });
    expect(outcome).toMatchObject({ ok: false, reason: 'min-stay' });
    expect(!outcome.ok && outcome.message).toBe('Estadia mínima de 3 noites nessas datas.');
  });

  describe('tipo em que o hotel define a unidade (guestPicksUnit=false)', () => {
    const hotelPicks = {
      ...result,
      roomTypes: [type({ guestPicksUnit: false, units: undefined, available: 2 })],
    };

    it('põe o TIPO no carrinho, sem unidade', () => {
      expect(chooseRoomFromSearch({ ...base, result: hotelPicks, room: luxo('r46') })).toEqual({
        ok: true,
        type: hotelPicks.roomTypes[0],
        plan: hotelPicks.roomTypes[0]!.plans[0],
      });
    });

    it('com todos os livres do tipo já no carrinho: avisa que acabaram', () => {
      const cart = [item('luxo'), item('luxo')];
      const outcome = chooseRoomFromSearch({
        ...base,
        result: hotelPicks,
        cart,
        room: luxo('r46'),
      });
      expect(outcome).toMatchObject({ ok: false, reason: 'taken' });
      expect(!outcome.ok && outcome.message).toMatch(/já estão na sua reserva/);
    });
  });
});

describe('apartamentos do carrinho marcados na planta', () => {
  it('só os com estadia que cruza as datas do mapa', () => {
    const cart = [
      item('luxo', 'r46'),
      item('luxo', 'r48', '2035-03-12', '2035-03-14'),
      item('std'),
    ];
    expect([...roomIdsInCart(cart, stay)]).toEqual(['r46']);
  });
});
