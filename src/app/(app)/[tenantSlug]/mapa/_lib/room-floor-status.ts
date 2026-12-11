import type { HousekeepingStatus } from '@/generated/prisma/enums';
import type { LocalDate } from '@/lib/dates';
import type { MapBar, MapRoom } from '@/modules/reservations/map-view';

export const ROOM_STATUS_LABELS = {
  OCCUPIED: 'Hospedado',
  RESERVED: 'Reservado',
  PENDING: 'Aguardando sinal',
  BLOCKED: 'Bloqueado / Manutenção',
  DIRTY: 'Sujo',
  CLEANING: 'Em limpeza',
  AVAILABLE: 'Livre',
} as const;

export type RoomFloorStatus = keyof typeof ROOM_STATUS_LABELS;

export const HOUSEKEEPING_LABELS: Record<HousekeepingStatus, string> = {
  CLEAN: 'Limpo',
  DIRTY: 'Sujo',
  CLEANING: 'Em limpeza',
  MAINTENANCE: 'Manutenção',
};

const housekeepingState: Record<HousekeepingStatus, RoomFloorStatus> = {
  CLEAN: 'AVAILABLE',
  DIRTY: 'DIRTY',
  CLEANING: 'CLEANING',
  MAINTENANCE: 'BLOCKED',
};

interface RoomFloorState {
  status: RoomFloorStatus;
  stay?: MapBar;
  block?: MapBar;
}

export function getRoomFloorStatuses(
  rooms: readonly MapRoom[],
  bars: readonly MapBar[],
  ref: LocalDate,
): Map<string, RoomFloorState> {
  const result = new Map<string, RoomFloorState>();
  for (const room of rooms) {
    result.set(room.id, { status: housekeepingState[room.housekeepingStatus] });
  }

  for (const bar of bars) {
    if (bar.startDate > ref || bar.endDate <= ref) continue;
    const state = result.get(bar.roomId);
    if (!state) continue;

    if (bar.kind === 'BLOCK') {
      state.block = bar;
      if (!state.stay) state.status = 'BLOCKED';
      continue;
    }

    switch (bar.reservation?.status) {
      case 'CHECKED_IN':
        state.status = 'OCCUPIED';
        break;
      case 'CONFIRMED':
        if (state.status === 'OCCUPIED') continue;
        state.status = 'RESERVED';
        break;
      case 'PENDING':
        if (state.stay) continue;
        state.status = 'PENDING';
        break;
      default:
        continue;
    }
    state.stay = bar;
  }
  return result;
}
