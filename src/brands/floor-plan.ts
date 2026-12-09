export const GUEST_COUNTS = [1, 2, 3] as const;
export type GuestCount = (typeof GUEST_COUNTS)[number];
export type OccupancyPrices = readonly [number | null, number | null, number | null];

export interface RoomPosition {
  number: string;
  side?: 'opposite';
  note?: string;
}

export interface WingDefinition {
  id: string;
  label: string;
  rooms: readonly RoomPosition[];
  category?: string;
}

export interface FloorDefinition {
  id: string;
  label: string;
  landmark?: string;
  wings: readonly WingDefinition[];
  /** Prancha de duas alas com circulação central. Cada coluna equivale a um módulo. */
  architecture?: {
    level: string;
    columns: number;
    stairColumn: number;
    stairLabel: string;
    reception?: string;
  };
}

export interface CategoryDefinition {
  name: string;
  filterLabel: string;
  description: string;
  amenities: readonly string[];
  prices: OccupancyPrices;
  premium?: boolean;
}

export interface HotelFloorPlan {
  floors: readonly FloorDefinition[];
  categories: readonly CategoryDefinition[];
}

export function defaultHotelFloors(
  rooms: readonly { number: string; floor: string | null }[],
): FloorDefinition[] {
  const groups = new Map<string | null, RoomPosition[]>();
  for (const { floor, number } of rooms) {
    const group = groups.get(floor) ?? [];
    group.push({ number });
    groups.set(floor, group);
  }
  return Array.from(groups, ([floor, positions], index) => ({
    id: `default-${index}`,
    label:
      floor === '0'
        ? 'Térreo'
        : floor && /^\d+$/.test(floor)
          ? `${floor}º Andar`
          : floor || 'Quartos',
    wings: [{ id: 'main', label: 'Apartamentos', rooms: positions }],
  }));
}
