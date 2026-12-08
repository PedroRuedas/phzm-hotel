import type { HotelFloorPlan } from './floor-plan';
import { hotelLiderFloorPlan } from './hotel-lider/floor-plan';

const plans = new Map<string, HotelFloorPlan>([['hotel-lider', hotelLiderFloorPlan]]);

export function getHotelFloorPlan(slug: string): HotelFloorPlan | undefined {
  return plans.get(slug);
}
