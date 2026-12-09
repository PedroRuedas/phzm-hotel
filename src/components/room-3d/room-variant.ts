import type { HotelFloorPlan } from '@/brands/floor-plan';

export function isLuxuryRoomType(roomTypeName: string, floorPlan?: HotelFloorPlan): boolean {
  const category = floorPlan?.categories.find(({ name }) => name === roomTypeName);
  return category ? category.premium === true : /luxo|su[ií]te|master|premium/i.test(roomTypeName);
}
