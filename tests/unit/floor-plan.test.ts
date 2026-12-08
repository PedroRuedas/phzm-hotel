import { describe, expect, it } from 'vitest';

import { hotelLiderFloorPlan } from '@/brands/hotel-lider/floor-plan';

describe('planta do Hotel Líder', () => {
  it('mantém os 48 apartamentos nas alas corretas, com o 33 do lado oposto', () => {
    const wings = hotelLiderFloorPlan.floors.flatMap((floor) => floor.wings);
    const rooms = wings.flatMap((wing) => wing.rooms);
    expect(rooms).toHaveLength(48);
    const even = (first: number, count: number) =>
      Array.from({ length: count }, (_, i) => String(first + i * 2).padStart(2, '0'));
    expect(wings.map((wing) => wing.rooms.map((room) => room.number))).toEqual([
      even(2, 15),
      even(68, 14),
      ['32', '33', ...even(34, 6)],
      even(46, 11),
    ]);
    expect(rooms.filter((room) => Number(room.number) % 2 === 1)).toEqual([
      expect.objectContaining({ number: '33', side: 'opposite' }),
    ]);
    expect(new Set(rooms.map(({ number }) => number)).size).toBe(48);
  });

  it('define a diária exata por ocupação', () => {
    expect(hotelLiderFloorPlan.categories.map(({ name, prices }) => [name, prices])).toEqual([
      ['Apto Standard Simples', [18000, 23000, 31000]],
      ['Apto Luxo', [20000, 26000, 33000]],
    ]);
  });
});
