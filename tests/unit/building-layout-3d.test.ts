import { describe, expect, it } from 'vitest';

import { layoutBuilding } from '@/app/(public-booking)/reservar/[tenantSlug]/_components/building-layout-3d';
import { defaultHotelFloors } from '@/brands/floor-plan';
import { hotelLiderFloorPlan } from '@/brands/hotel-lider/floor-plan';

describe('geometria da planta 3D', () => {
  it('posiciona o Térreo sob o 1º Andar e mantém o apartamento 33 do outro lado', () => {
    const building = layoutBuilding(hotelLiderFloorPlan.floors);
    expect(building.floors.map(({ id }) => id)).toEqual(['0', '1']);
    const [ground, upper] = building.floors;
    expect(ground?.rooms).toHaveLength(19);
    expect(upper?.rooms).toHaveLength(29);
    const standard = ground?.rooms.find(({ number }) => number === '32');
    const opposite = ground?.rooms.find(({ number }) => number === '33');
    expect(standard).toBeDefined();
    expect(opposite).toMatchObject({ x: standard?.x, z: -(standard?.z ?? 0) });
    for (const floor of building.floors) {
      expect(new Set(floor.rooms.map(({ x, z }) => `${x}/${z}`)).size).toBe(floor.rooms.length);
    }
  });

  it('acomoda um hotel sem alas cadastradas nos dois lados do corredor', () => {
    const building = layoutBuilding(
      defaultHotelFloors([
        { number: 'A', floor: '2' },
        { number: 'B', floor: '0' },
        { number: 'C', floor: '0' },
        { number: 'D', floor: '0' },
      ]),
    );
    expect(building.floors.map(({ label }) => label)).toEqual(['Térreo', '2º Andar']);
    expect(building.floors[0]?.rooms.map(({ number, z }) => [number, Math.sign(z)])).toEqual([
      ['B', 1],
      ['C', 1],
      ['D', -1],
    ]);
  });
});
