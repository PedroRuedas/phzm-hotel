import type { FloorDefinition, RoomPosition } from '@/brands/floor-plan';

export const STAIR_WIDTH = 2;

interface PlacedRoom {
  position: RoomPosition;
  column: number;
}

export function getArchitecturalLayout(floor: FloorDefinition) {
  const { architecture } = floor;
  const [firstWing, secondWing] = floor.wings;
  if (!architecture || !firstWing || !secondWing) return undefined;

  const { columns, stairColumn } = architecture;
  const upper: PlacedRoom[] = [];
  const lower: PlacedRoom[] = [];
  let column = 1;
  for (const position of firstWing.rooms) {
    if (position.side === 'opposite') {
      lower.push({ position, column: upper.at(-1)?.column ?? column });
    } else {
      if (column === stairColumn) column += STAIR_WIDTH;
      upper.push({ position, column });
      column++;
    }
  }

  const secondWingStart = columns - secondWing.rooms.length + 1;
  lower.push(
    ...secondWing.rooms.map((position, index) => ({ position, column: secondWingStart + index })),
  );

  return { ...architecture, firstWing, secondWing, secondWingStart, upper, lower };
}
