import { describe, expect, it } from 'vitest';

import { getRoomFloorStatuses } from '@/app/(app)/[tenantSlug]/mapa/_lib/room-floor-status';
import type { HousekeepingStatus, ReservationStatus } from '@/generated/prisma/enums';
import { addDays, parseLocalDate } from '@/lib/dates';
import type { MapBar, MapRoom } from '@/modules/reservations/map-view';

const ref = parseLocalDate('2026-12-09');
const room = (housekeepingStatus: HousekeepingStatus, id = 'r1'): MapRoom => ({
  id,
  name: '101',
  floor: null,
  roomTypeId: 'standard',
  roomTypeName: 'Standard',
  housekeepingStatus,
  calendarConflicts: 0,
});
const block: MapBar = {
  kind: 'BLOCK',
  roomId: 'r1',
  occupancyId: 'block',
  startDate: ref,
  endDate: addDays(ref, 2),
  block: { id: 'block', kind: 'EXTERNAL', reason: null },
};
const stay = (status: ReservationStatus): MapBar => ({
  kind: 'STAY',
  roomId: 'r1',
  occupancyId: status,
  startDate: ref,
  endDate: addDays(ref, 2),
  reservation: {
    status,
    stayId: status,
    id: status,
    code: 'ABC',
    guestName: 'Ana',
    channel: 'DESK',
    balance: 0,
  },
});

describe('estado do quarto na planta', () => {
  it.each([
    ['CLEAN', 'AVAILABLE'],
    ['DIRTY', 'DIRTY'],
    ['CLEANING', 'CLEANING'],
    ['MAINTENANCE', 'BLOCKED'],
  ] as const)('usa governança %s quando o quarto está sem ocupação', (housekeeping, status) => {
    expect(getRoomFloorStatuses([room(housekeeping)], [], ref).get('r1')).toEqual({ status });
  });

  it.each([
    ['CHECKED_IN', 'OCCUPIED'],
    ['CONFIRMED', 'RESERVED'],
    ['PENDING', 'PENDING'],
  ] as const)('prioriza a estadia %s sobre bloqueio e manutenção', (reservationStatus, status) => {
    const active = stay(reservationStatus);
    for (const bars of [
      [block, active],
      [active, block],
    ]) {
      expect(getRoomFloorStatuses([room('MAINTENANCE')], bars, ref).get('r1')).toEqual({
        status,
        stay: active,
        block,
      });
    }
  });

  it('prioriza check-in, confirmação e pendência independentemente da ordem', () => {
    const occupied = stay('CHECKED_IN');
    const reserved = stay('CONFIRMED');
    const pending = stay('PENDING');
    for (const [winner, bars] of [
      [occupied, [occupied, reserved, pending]],
      [reserved, [reserved, pending]],
    ] as const) {
      for (const ordered of [bars, [...bars].reverse()]) {
        expect(getRoomFloorStatuses([room('CLEAN')], ordered, ref).get('r1')?.stay).toBe(winner);
      }
    }
  });

  it.each([block, stay('CHECKED_IN')])('inclui chegada e exclui saída para $kind', (bar) => {
    for (const offset of [-1, 0, 1, 2, 3]) {
      const state = getRoomFloorStatuses([room('DIRTY')], [bar], addDays(ref, offset)).get('r1');
      if (offset === 0 || offset === 1) {
        expect(state).toEqual(
          bar.kind === 'BLOCK'
            ? { status: 'BLOCKED', block: bar }
            : { status: 'OCCUPIED', stay: bar },
        );
      } else {
        expect(state).toEqual({ status: 'DIRTY' });
      }
    }
  });

  it('ignora reservas encerradas, barras sem reserva e barras de outro quarto', () => {
    const bars = [
      stay('NO_SHOW'),
      stay('CHECKED_OUT'),
      stay('CANCELLED'),
      stay('EXPIRED'),
      { ...stay('PENDING'), reservation: undefined },
      { ...block, roomId: 'ausente' },
    ];
    expect(getRoomFloorStatuses([room('CLEAN'), room('CLEANING', 'r2')], bars, ref)).toEqual(
      new Map([
        ['r1', { status: 'AVAILABLE' }],
        ['r2', { status: 'CLEANING' }],
      ]),
    );
  });
});
