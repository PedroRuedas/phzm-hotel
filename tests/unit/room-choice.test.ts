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
const stay = { checkIn: '2035-03-10', checkOut: '2035-03-12' } as const;
const base = { result, searching: false, stay, cart: [], maxStays: 5 };

describe('apartamento escolhido na planta → item do carrinho', () => {
  it('acha o tipo, a tarifa padrão (a primeira) e a unidade do apartamento na busca atual', () => {
    expect(chooseRoomFromSearch({ ...base, roomId: 'r48' })).toEqual({
      ok: true,
      type: result.roomTypes[1],
      plan: result.roomTypes[1]!.plans[0],
      unit: { roomId: 'r48', name: '48' },
    });
  });

  it('sem busca feita: pede as datas e as pessoas (o aviso sai na busca)', () => {
    const outcome = chooseRoomFromSearch({ ...base, result: null, roomId: 'r48' });
    expect(outcome).toMatchObject({ ok: false, reason: 'no-search' });
    expect(!outcome.ok && outcome.message).toMatch(/datas e o número de pessoas/);
  });

  it('busca em andamento: pede para aguardar', () => {
    const outcome = chooseRoomFromSearch({ ...base, result: null, searching: true, roomId: 'r48' });
    expect(outcome).toMatchObject({ ok: false, reason: 'searching' });
  });

  it('mapa com outras datas que a busca: não adiciona', () => {
    const outcome = chooseRoomFromSearch({
      ...base,
      stay: { checkIn: '2035-03-11', checkOut: '2035-03-12' },
      roomId: 'r48',
    });
    expect(outcome).toMatchObject({ ok: false, reason: 'other-dates' });
  });

  it('apartamento que não está livre na busca (ocupado nesse meio-tempo): avisa', () => {
    const outcome = chooseRoomFromSearch({ ...base, roomId: 'r68' });
    expect(outcome).toMatchObject({ ok: false, reason: 'taken' });
    expect(!outcome.ok && outcome.message).toMatch(/não está mais livre/);
  });

  it('já no carrinho nas mesmas datas: não adiciona de novo', () => {
    const cart = [{ roomId: 'r48', checkIn: '2035-03-11', checkOut: '2035-03-13' }];
    expect(chooseRoomFromSearch({ ...base, cart, roomId: 'r48' })).toMatchObject({
      ok: false,
      reason: 'in-cart',
    });
  });

  it('carrinho cheio: recusa com o motivo de sempre', () => {
    const cart = Array.from({ length: 5 }, (_, i) => ({
      roomId: `x${i}`,
      checkIn: '2035-03-10',
      checkOut: '2035-03-12',
    }));
    const outcome = chooseRoomFromSearch({ ...base, cart, roomId: 'r48' });
    expect(outcome).toMatchObject({ ok: false, reason: 'cart-full' });
    expect(!outcome.ok && outcome.message).toBe('Até 5 quartos por reserva.');
  });

  it('estadia mínima da tarifa padrão violada: mostra a regra', () => {
    const minStay = {
      ...result,
      roomTypes: [type({ plans: [plan('p', { minStay: 3, minStayViolated: true })] })],
    };
    const outcome = chooseRoomFromSearch({ ...base, result: minStay, roomId: 'r46' });
    expect(outcome).toMatchObject({ ok: false, reason: 'min-stay' });
    expect(!outcome.ok && outcome.message).toBe('Estadia mínima de 3 noites nessas datas.');
  });

  it('tipo em que o hotel escolhe a unidade: não promete o apartamento', () => {
    const hotelPicks = {
      ...result,
      roomTypes: [type({ guestPicksUnit: false, units: undefined })],
    };
    const outcome = chooseRoomFromSearch({ ...base, result: hotelPicks, roomId: 'r46' });
    expect(outcome).toMatchObject({ ok: false, reason: 'taken' });
  });
});

describe('apartamentos do carrinho marcados na planta', () => {
  it('só os com estadia que cruza as datas do mapa', () => {
    const cart = [
      { roomId: 'r46', checkIn: '2035-03-10', checkOut: '2035-03-12' },
      { roomId: 'r48', checkIn: '2035-03-12', checkOut: '2035-03-14' },
      { checkIn: '2035-03-10', checkOut: '2035-03-12' },
    ];
    expect([...roomIdsInCart(cart, stay)]).toEqual(['r46']);
  });
});
