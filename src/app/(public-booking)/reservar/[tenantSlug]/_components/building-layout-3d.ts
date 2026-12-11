import type { FloorDefinition } from '@/brands/floor-plan';

import { ROOM_DEPTH, ROOM_WIDTH } from '@/components/room-3d/room-geometry';

export { ROOM_DEPTH, ROOM_WIDTH };
export const CORRIDOR_WIDTH = 2.5;
export const FLOOR_HEIGHT = 3.05;
export const LOBBY_LENGTH = 5.8;
export const BUILDING_DEPTH = ROOM_DEPTH * 2 + CORRIDOR_WIDTH;

type Side = 1 | -1;

interface RoomPlacement {
  number: string;
  x: number;
  z: number;
  side: Side;
}

function floorNumber({ id, label }: FloorDefinition) {
  if (id === '0' || /^térreo$/i.test(label.trim())) return 0;
  const level = /^(\d+)(?:[º°]|\s|$)/.exec(label)?.[1] ?? /^\d+$/.exec(id)?.[0];
  return level === undefined ? Infinity : Number(level);
}

export function layoutBuilding(floors: readonly FloorDefinition[]) {
  const layouts = floors
    .toSorted((a, b) => floorNumber(a) - floorNumber(b))
    .map(({ id, label, landmark, wings }) => {
      const rooms: RoomPlacement[] = [];
      const columns = { 1: 0, [-1]: 0 };
      const roomCenterZ = (ROOM_DEPTH + CORRIDOR_WIDTH) / 2;
      function place(number: string, column: number, side: Side) {
        rooms.push({ number, x: (column + 0.5) * ROOM_WIDTH, z: side * roomCenterZ, side });
      }

      const explicitSides = wings.some((wing) =>
        wing.rooms.some(({ side }) => side === 'opposite'),
      );
      // Keep rooms explicitly across the corridor aligned with their wing's first rooms.
      for (const [index, wing] of wings.entries()) {
        const side = index % 2 === 0 ? -1 : 1;
        columns[side] += wing.rooms.filter((room) => room.side === 'opposite').length;
      }
      const oppositeColumns = { 1: 0, [-1]: 0 };
      const signs = wings.map((wing, index) => {
        const side = index % 2 === 0 ? 1 : -1;
        const otherSide = side === 1 ? -1 : 1;
        const first = columns[side];
        const splitAt =
          wings.length === 1 && !explicitSides ? Math.ceil(wing.rooms.length / 2) : Infinity;
        for (const [roomIndex, room] of wing.rooms.entries()) {
          if (room.side === 'opposite') place(room.number, oppositeColumns[otherSide]++, otherSide);
          else if (roomIndex >= splitAt) place(room.number, columns[otherSide]++, otherSide);
          else place(room.number, columns[side]++, side);
        }
        return { label: `${label} · ${wing.label}`, x: (first + 0.57) * ROOM_WIDTH, side };
      });
      return {
        id,
        label,
        landmark,
        rooms,
        signs,
        length: Math.max(1, columns[1], columns[-1]) * ROOM_WIDTH,
      };
    });
  const length = Math.max(ROOM_WIDTH, ...layouts.map((floor) => floor.length));
  const origin = (length - LOBBY_LENGTH) / 2;

  return {
    length,
    entrance: -LOBBY_LENGTH - origin,
    floors: layouts.map((floor) => ({
      ...floor,
      rooms: floor.rooms.map((room) => ({ ...room, x: room.x - origin })),
      signs: floor.signs.map((sign) => ({ ...sign, x: sign.x - origin })),
    })),
  };
}

export type BuildingLayout = ReturnType<typeof layoutBuilding>;
