/**
 * Leituras da tela "Nova reserva" (balcão): o que se pode vender (tipos com quartos ativos e
 * planos ativos) e a conferência ao vivo de uma estadia (quartos livres do tipo nas datas e
 * o preço noite a noite). Só leitura: nenhuma escrita, nenhum audit, nenhum lock. Quem grava
 * é `createDeskReservation`, que confere tudo de novo.
 */
import { z } from 'zod';

import { todayIn, type LocalDate } from '@/lib/dates';
import { quoteStay, type Quote } from '@/modules/rates/quote';
import { getPricingContext } from '@/modules/rates/rates';
import { getSettings } from '@/modules/settings/settings';
import { NotFoundError } from '@/server/auth/errors';
import { requireMembership } from '@/server/auth/session';
import { withTenant } from '@/server/db/tenant';

import { findAvailableRooms } from './occupancy';
import { RatePlanInactiveError, checkOutAfterCheckIn, localDate, notTooLong } from './shared';

export interface DeskRoomType {
  id: string;
  name: string;
  baseOccupancy: number;
  maxOccupancy: number;
  rooms: Array<{ id: string; name: string }>;
  plans: Array<{ id: string; name: string }>;
}

export interface DeskFormOptions {
  /** Hoje no fuso do hotel. */
  today: LocalDate;
  /** Só tipos com ao menos um quarto ativo e um plano ativo (há o que vender). */
  roomTypes: DeskRoomType[];
  /** Horas que a reserva "aguardando sinal" segura o quarto (configuração do hotel). */
  deskHoldHours: number;
}

/** Tipos, quartos ativos e planos ativos (exige `reservations.write`). */
export async function getDeskFormOptions(
  headers: Headers,
  tenantSlug: string,
  deps: { now?: Date } = {},
): Promise<DeskFormOptions> {
  // Leitura: o painel suspenso fica só para consulta (D4).
  const { tenantId } = await requireMembership(headers, tenantSlug, 'reservations.write', {
    allowWhenSuspended: true,
  });
  return withTenant(tenantId, async (tx) => {
    const tenant = await tx.tenant.findFirst({
      where: { id: tenantId },
      select: { timezone: true },
    });
    if (!tenant) throw new NotFoundError();
    const types = await tx.roomType.findMany({
      where: { tenantId },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        name: true,
        baseOccupancy: true,
        maxOccupancy: true,
        rooms: {
          where: { tenantId, active: true },
          orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
          select: { id: true, name: true },
        },
        ratePlans: {
          where: { tenantId, active: true },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: { id: true, name: true },
        },
      },
    });
    const settings = await getSettings(tx, tenantId);
    return {
      today: todayIn(tenant.timezone, deps.now ?? new Date()),
      deskHoldHours: settings.deskHoldHours,
      roomTypes: types
        .filter((t) => t.rooms.length > 0 && t.ratePlans.length > 0)
        .map(({ ratePlans, ...t }) => ({ ...t, plans: ratePlans })),
    };
  });
}

const stayCheckInput = z
  .object({
    roomTypeId: z.uuid(),
    roomId: z.uuid().optional(),
    ratePlanId: z.uuid().optional(),
    checkIn: localDate,
    checkOut: localDate,
    adults: z.number().int().min(1).max(20),
    children: z.number().int().min(0).max(20).default(0),
  })
  .refine(...checkOutAfterCheckIn)
  .refine(...notTooLong);

export type StayCheckInput = z.input<typeof stayCheckInput>;

export interface StayCheck {
  /** Quartos ativos do tipo sem ocupação nas datas. */
  freeRoomIds: string[];
  /** O quarto escolhido está livre? `null` sem quarto escolhido. */
  roomAvailable: boolean | null;
  maxOccupancy: number;
  /** Adultos + crianças acima do máximo do tipo (sem cotação). */
  overCapacity: boolean;
  /** `null` sem quarto/plano escolhido ou acima da capacidade. */
  quote: Quote | null;
}

/**
 * Confere uma estadia da nova reserva (exige `reservations.write`). Estadia mínima violada
 * vem na cotação (`minStayViolated`), não como erro. Plano desativado →
 * `RatePlanInactiveError`; tipo, quarto ou plano de outro hotel/tipo → `NotFoundError`.
 */
export async function checkDeskStay(
  headers: Headers,
  tenantSlug: string,
  rawInput: StayCheckInput,
): Promise<StayCheck> {
  // Leitura: o painel suspenso fica só para consulta (D4).
  const { tenantId } = await requireMembership(headers, tenantSlug, 'reservations.write', {
    allowWhenSuspended: true,
  });
  const input = stayCheckInput.parse(rawInput);
  return withTenant(tenantId, async (tx) => {
    const type = await tx.roomType.findFirst({
      where: { id: input.roomTypeId, tenantId },
      select: { maxOccupancy: true },
    });
    if (!type) throw new NotFoundError();
    if (input.roomId) {
      const room = await tx.room.findFirst({
        where: { id: input.roomId, tenantId, roomTypeId: input.roomTypeId },
        select: { id: true },
      });
      if (!room) throw new NotFoundError();
    }
    const free = await findAvailableRooms(tx, {
      tenantId,
      roomTypeId: input.roomTypeId,
      startDate: input.checkIn,
      endDate: input.checkOut,
    });
    const freeRoomIds = free.map((r) => r.roomId);
    const overCapacity = input.adults + input.children > type.maxOccupancy;
    const result: StayCheck = {
      freeRoomIds,
      roomAvailable: input.roomId ? freeRoomIds.includes(input.roomId) : null,
      maxOccupancy: type.maxOccupancy,
      overCapacity,
      quote: null,
    };
    if (!input.roomId || !input.ratePlanId || overCapacity) return result;

    const plan = await tx.ratePlan.findFirst({
      where: { id: input.ratePlanId, tenantId, roomTypeId: input.roomTypeId },
      select: { active: true },
    });
    if (!plan) throw new NotFoundError();
    if (!plan.active) throw new RatePlanInactiveError(input.ratePlanId);
    const ctx = await getPricingContext(tx, {
      tenantId,
      roomTypeId: input.roomTypeId,
      ratePlanId: input.ratePlanId,
      checkIn: input.checkIn,
      checkOut: input.checkOut,
    });
    // Capacidade já conferida acima; outra recusa do motor (InvalidStayError) segue como erro.
    result.quote = quoteStay({
      ...ctx,
      checkIn: input.checkIn,
      checkOut: input.checkOut,
      adults: input.adults,
      children: input.children,
    });
    return result;
  });
}
