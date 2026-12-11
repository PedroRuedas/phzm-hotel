import { describe, expect, it } from 'vitest';

import { getArchitecturalLayout } from '@/app/(public-booking)/reservar/[tenantSlug]/_components/architectural-layout';
import { defaultHotelFloors } from '@/brands/floor-plan';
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

  it('alinha as escadas e mantém o 33 em frente ao 32, na face da segunda ala', () => {
    const upper = getArchitecturalLayout(hotelLiderFloorPlan.floors[0]!)!;
    const ground = getArchitecturalLayout(hotelLiderFloorPlan.floors[1]!)!;

    expect(upper.stairColumn).toBe(8);
    expect(ground.stairColumn).toBe(upper.stairColumn);
    expect(upper.columns).toBe(ground.columns);
    expect(upper.upper).toHaveLength(15);
    expect(upper.upper[7]).toMatchObject({ position: { number: '16' }, column: 10 });
    expect(upper.lower).toHaveLength(14);
    expect(ground.upper[0]).toMatchObject({ position: { number: '32' }, column: 1 });
    expect(ground.lower[0]).toMatchObject({ position: { number: '33' }, column: 1 });
    expect(ground.lower[1]).toMatchObject({ position: { number: '46' }, column: 7 });
    expect(ground.upper).toHaveLength(7);
    expect(ground.lower).toHaveLength(12);
    expect(ground.reception).toBe('Recepção / Entrada principal');
  });

  it('deixa os andares sem desenho cadastrado seguirem pela planta genérica', () => {
    const [floor] = defaultHotelFloors([{ number: '101', floor: '1' }]);
    expect(getArchitecturalLayout(floor!)).toBeUndefined();
  });
});
