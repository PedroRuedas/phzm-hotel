import { describe, expect, it } from 'vitest';

import type { HotelFloorPlan } from '@/brands/floor-plan';
import { hotelLiderFloorPlan } from '@/brands/hotel-lider/floor-plan';
import { isLuxuryRoomType } from '@/components/room-3d/room-variant';

describe('variante do quarto', () => {
  it('respeita as categorias cadastradas pelo hotel', () => {
    expect(isLuxuryRoomType('Apto Standard Simples', hotelLiderFloorPlan)).toBe(false);
    expect(isLuxuryRoomType('Apto Luxo', hotelLiderFloorPlan)).toBe(true);
    const floorPlan: HotelFloorPlan = {
      floors: [],
      categories: [
        { ...hotelLiderFloorPlan.categories[0]!, name: 'Cobertura', premium: true },
        { ...hotelLiderFloorPlan.categories[0]!, name: 'Suíte econômica', premium: false },
      ],
    };
    expect(isLuxuryRoomType('Cobertura', floorPlan)).toBe(true);
    expect(isLuxuryRoomType('Suíte econômica', floorPlan)).toBe(false);
    expect(isLuxuryRoomType('Suíte panorâmica', floorPlan)).toBe(true);
  });

  it.each(['Luxo', 'suite', 'SUÍTE', 'Master', 'Premium'])('reconhece %s sem planta', (name) => {
    expect(isLuxuryRoomType(name)).toBe(true);
  });

  it('identifica o quarto padrão sem planta', () => {
    expect(isLuxuryRoomType('Standard')).toBe(false);
  });
});
