import { cache } from 'react';

import {
  defaultHotelFloors,
  type FloorDefinition,
  type GuestCount,
  type OccupancyPrices,
} from '@/brands/floor-plan';
import { getHotelFloorPlan } from '@/brands/floor-plan-registry';
import { addDays, diffDays, todayIn, toDbDate, type LocalDate } from '@/lib/dates';
import { isSlugFormat } from '@/modules/tenants/slug';
import { db } from '@/server/db/client';
import { withTenant } from '@/server/db/tenant';

import { LAST_CHECK_IN, parsePublicDate, publicGuests, type PublicStay } from './stay';

export interface PublicStayQuery {
  checkIn?: string | undefined;
  checkOut?: string | undefined;
  guests?: number | undefined;
}

export interface PublicRoomCategory {
  /** Id do tipo (do próprio hotel): a planta acha o tipo na busca do hóspede. */
  roomTypeId: string;
  name: string;
  /** O hóspede escolhe a unidade; senão, o hotel define o número na chegada. */
  guestPicksUnit: boolean;
  filterLabel: string;
  description: string | null;
  amenities: readonly string[];
  maxGuests: number;
  prices: OccupancyPrices;
  perNight: number | null;
  total: number | null;
  premium: boolean;
  availableCount: number;
}

export interface PublicRoom {
  /** Id do quarto (do próprio hotel): a planta põe esta unidade no carrinho. */
  roomId: string;
  number: string;
  category: string;
  available: boolean;
  prices: OccupancyPrices;
  perNight: number | null;
  total: number | null;
}

async function tenantIdBySlug(slug: string): Promise<string | null> {
  if (!isSlugFormat(slug)) return null;
  const [row] = await db.$queryRaw<{ id: string | null }[]>`
    select public.tenant_id_by_slug(${slug}) as id`;
  return row?.id ?? null;
}

const publicTenantFields = { name: true, slug: true, timezone: true, brandKey: true } as const;

export const getPublicHotelIdentity = cache(async (slug: string) => {
  const id = await tenantIdBySlug(slug);
  if (!id) return null;
  return withTenant(id, (tx) =>
    tx.tenant.findUnique({ where: { id }, select: publicTenantFields }),
  );
});

function normalizeStay(query: PublicStayQuery, today: LocalDate): PublicStay {
  const start = parsePublicDate(query.checkIn);
  const checkIn = start && start <= LAST_CHECK_IN ? start : today;
  const end = parsePublicDate(query.checkOut);
  const checkOut = end && end > checkIn ? end : addDays(checkIn, 1);
  const guests = publicGuests(query.guests);
  return { today, checkIn, checkOut, guests, nights: diffDays(checkIn, checkOut) };
}

/** A relação de quartos ativos define quais categorias estão na vitrine. */
export async function getPublicHotelView(tenantSlug: string, query: PublicStayQuery = {}) {
  const tenantId = await tenantIdBySlug(tenantSlug);
  if (!tenantId) return null;

  return withTenant(tenantId, async (tx) => {
    const tenant = await tx.tenant.findUnique({
      where: { id: tenantId },
      select: publicTenantFields,
    });
    if (!tenant) return null;

    const stay = normalizeStay(query, todayIn(tenant.timezone, new Date()));
    const custom = getHotelFloorPlan(tenant.slug);
    const plannedNumbers = custom?.floors.flatMap((floor) =>
      floor.wings.flatMap((wing) => wing.rooms.map((room) => room.number)),
    );
    const activeRooms = {
      tenantId,
      active: true,
      ...(plannedNumbers && { name: { in: plannedNumbers } }),
    };
    const data = await tx.roomType.findMany({
      where: { tenantId, rooms: { some: activeRooms } },
      orderBy: { name: 'asc' },
      select: {
        id: true,
        name: true,
        guestPicksUnit: true,
        description: true,
        maxOccupancy: true,
        baseOccupancy: true,
        basePrice: true,
        extraAdultPrice: true,
        rooms: {
          where: activeRooms,
          orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
          select: {
            id: true,
            name: true,
            floor: true,
            _count: {
              select: {
                occupancies: {
                  where: {
                    tenantId,
                    active: true,
                    startDate: { lt: toDbDate(stay.checkOut) },
                    endDate: { gt: toDbDate(stay.checkIn) },
                  },
                },
              },
            },
          },
        },
      },
    });

    const rooms: PublicRoom[] = [];
    const positions: { number: string; floor: string | null }[] = [];
    const categories: PublicRoomCategory[] = data.map((type) => {
      const category = custom?.categories.find(({ name }) => name === type.name);
      function priceFor(guests: GuestCount) {
        if (guests > type.maxOccupancy) return null;
        if (category) return category.prices[guests - 1] ?? null;
        return type.basePrice + Math.max(0, guests - type.baseOccupancy) * type.extraAdultPrice;
      }
      const prices: OccupancyPrices = [priceFor(1), priceFor(2), priceFor(3)];
      const perNight = priceFor(stay.guests);
      const total = perNight === null ? null : perNight * stay.nights;

      let availableCount = 0;
      for (const room of type.rooms) {
        const available = room._count.occupancies === 0;
        if (available && perNight !== null) availableCount++;
        rooms.push({
          roomId: room.id,
          number: room.name,
          category: type.name,
          available,
          prices,
          perNight,
          total,
        });
        positions.push({ number: room.name, floor: room.floor });
      }

      return {
        roomTypeId: type.id,
        name: type.name,
        guestPicksUnit: type.guestPicksUnit,
        filterLabel: category?.filterLabel ?? type.name,
        description: type.description ?? category?.description ?? null,
        amenities: category?.amenities ?? [],
        maxGuests: type.maxOccupancy,
        prices,
        perNight,
        total,
        premium: category?.premium ?? false,
        availableCount,
      };
    });

    if (custom) {
      const order = new Map(custom.categories.map(({ name }, index) => [name, index]));
      categories.sort(
        (a, b) => (order.get(a.name) ?? order.size) - (order.get(b.name) ?? order.size),
      );
    }
    const activeNumbers = new Set(positions.map(({ number }) => number));
    const customFloors: FloorDefinition[] =
      custom?.floors
        .map((floor) => ({
          ...floor,
          wings: floor.wings
            .map((wing) => ({
              ...wing,
              rooms: wing.rooms.filter(({ number }) => activeNumbers.has(number)),
            }))
            .filter((wing) => wing.rooms.length > 0),
        }))
        .filter((floor) => floor.wings.length > 0) ?? [];
    const floors = custom ? customFloors : defaultHotelFloors(positions);

    return { tenant, stay, rooms, categories, floorPlan: { floors } };
  });
}
