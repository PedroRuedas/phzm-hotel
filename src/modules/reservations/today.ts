/**
 * Chegadas e saídas do dia: a mesma regra para a aba "Hoje" (contagens) e os Indicadores
 * (lista com link para a ficha). `today` é a data do hotel no formato do Prisma (`toDbDate`).
 */
import type { Prisma } from '@/generated/prisma/client';
import { todayIn, toDbDate, type LocalDate } from '@/lib/dates';
import { requireMembership } from '@/server/auth/session';
import { withTenant, type TenantTx } from '@/server/db/tenant';

/** Estadias que entram hoje e ainda não fizeram check-in. */
export function arrivalsWhere(tenantId: string, today: Date): Prisma.StayWhereInput {
  return { tenantId, checkIn: today, reservation: { status: { in: ['PENDING', 'CONFIRMED'] } } };
}

/** Estadias que saem hoje e ainda não fizeram check-out. */
export function departuresWhere(tenantId: string, today: Date): Prisma.StayWhereInput {
  return {
    tenantId,
    checkOut: today,
    reservation: { status: { in: ['PENDING', 'CONFIRMED', 'CHECKED_IN'] } },
  };
}

export interface TodayMovement {
  code: string;
  guestName: string;
  roomName: string;
}

const movementSelect = {
  room: { select: { name: true } },
  reservation: { select: { code: true, guest: { select: { name: true } } } },
} as const;
const orderBy = [{ room: { sortOrder: 'asc' as const } }, { room: { name: 'asc' as const } }];

type MovementRow = Prisma.StayGetPayload<{ select: typeof movementSelect }>;

function toMovement(s: MovementRow): TodayMovement {
  return { code: s.reservation.code, guestName: s.reservation.guest.name, roomName: s.room.name };
}

export async function readTodayMovements(tx: TenantTx, tenantId: string, today: LocalDate) {
  const arrivals = await tx.stay.findMany({
    where: arrivalsWhere(tenantId, toDbDate(today)),
    select: movementSelect,
    orderBy,
  });
  const departures = await tx.stay.findMany({
    where: departuresWhere(tenantId, toDbDate(today)),
    select: movementSelect,
    orderBy,
  });
  return { today, arrivals: arrivals.map(toMovement), departures: departures.map(toMovement) };
}

/** Dados operacionais do dia, inclusive para a Recepção. */
export async function loadToday(headers: Headers, tenantSlug: string, now: Date) {
  const { tenantId } = await requireMembership(headers, tenantSlug, 'reservations.write', {
    allowWhenSuspended: true,
  });
  return withTenant(tenantId, async (tx) => {
    const { timezone } = await tx.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { timezone: true },
    });
    const movements = await readTodayMovements(tx, tenantId, todayIn(timezone, now));
    const stays = await tx.stay.findMany({
      where: { tenantId, reservation: { status: 'CHECKED_IN' } },
      select: { ...movementSelect, adults: true, children: true },
      orderBy,
    });
    const inHouse = stays.map((s) => ({
      ...toMovement(s),
      adults: s.adults,
      children: s.children,
    }));
    const pendingRooms = await tx.room.count({
      where: { tenantId, active: true, housekeepingStatus: { in: ['DIRTY', 'CLEANING'] } },
    });
    return {
      ...movements,
      inHouse,
      pendingRooms,
      adults: inHouse.reduce((sum, s) => sum + s.adults, 0),
      children: inHouse.reduce((sum, s) => sum + s.children, 0),
    };
  });
}
