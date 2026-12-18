import { z } from 'zod';

import { todayIn, toDbDate } from '@/lib/dates';
import { definedOnly } from '@/lib/patch';
import { recordAudit } from '@/modules/audit/audit';
import { assertRoomCapacity } from '@/modules/billing/gates';
import { createDefaultRatePlan } from '@/modules/rates/policy';
import { lockRooms } from '@/modules/reservations/room-lock';
import { NotFoundError } from '@/server/auth/errors';
import { requireMembership } from '@/server/auth/session';
import { withTenant, type TenantTx } from '@/server/db/tenant';

const ROOM_TYPE_IN_USE_MESSAGES = {
  ROOMS: 'Este tipo de quarto ainda tem quartos. Mova ou remova os quartos antes.',
  PRICING: 'Este tipo de quarto tem regras de preço ou planos tarifários extras. Remova-os antes.',
  /** FK RESTRICT disparada por algo que ainda referencia o tipo ou o plano (ex.: reservas). */
  REFERENCED: 'Este tipo de quarto ainda está em uso e não pode ser removido.',
} as const;

export type RoomTypeInUseReason = keyof typeof ROOM_TYPE_IN_USE_MESSAGES;

export class RoomTypeInUseError extends Error {
  readonly code = 'ROOM_TYPE_IN_USE' as const;
  constructor(
    readonly reason: RoomTypeInUseReason = 'ROOMS',
    message: string = ROOM_TYPE_IN_USE_MESSAGES[reason],
  ) {
    super(message);
    this.name = 'RoomTypeInUseError';
  }
}

function isFkViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2003';
}

const ROOM_HAS_FUTURE_STAYS_MESSAGES = {
  DEACTIVATE: 'Este quarto tem reservas futuras. Mova ou cancele antes de desativar.',
  RETYPE: 'Este quarto tem reservas futuras. Mova ou cancele antes de mudar o tipo.',
} as const;

export type RoomHasFutureStaysReason = keyof typeof ROOM_HAS_FUTURE_STAYS_MESSAGES;

/** Lançado ao desativar ou mudar o tipo de um quarto com estadias futuras ou em curso. */
export class RoomHasFutureStaysError extends Error {
  readonly code = 'ROOM_HAS_FUTURE_STAYS' as const;
  constructor(
    readonly reason: RoomHasFutureStaysReason = 'DEACTIVATE',
    message: string = ROOM_HAS_FUTURE_STAYS_MESSAGES[reason],
  ) {
    super(message);
    this.name = 'RoomHasFutureStaysError';
  }
}

/**
 * Estadia "futura" = ocupação ativa do tipo STAY com `end_date > hoje` no fuso do hotel.
 * Inclui o hóspede na casa; quem sai hoje (`end_date == hoje`) já conta como passado.
 * Bloqueios não contam: são do próprio quarto e não prendem hóspede.
 */
async function assertNoFutureStays(
  tx: TenantTx,
  tenantId: string,
  roomId: string,
  reason: RoomHasFutureStaysReason,
) {
  const tenant = await tx.tenant.findFirst({
    where: { id: tenantId },
    select: { timezone: true },
  });
  if (!tenant) throw new NotFoundError();
  const today = todayIn(tenant.timezone, new Date());
  const future = await tx.roomOccupancy.count({
    where: { tenantId, roomId, kind: 'STAY', active: true, endDate: { gt: toDbDate(today) } },
  });
  if (future > 0) throw new RoomHasFutureStaysError(reason);
}

export class DuplicateNameError extends Error {
  readonly code = 'DUPLICATE_NAME' as const;
  constructor(message: string) {
    super(message);
    this.name = 'DuplicateNameError';
  }
}

const ROOM_DUPLICATE = 'Já existe um quarto com esse nome.';
const ROOM_TYPE_DUPLICATE = 'Já existe um tipo de quarto com esse nome.';

const cents = z.number().int().min(0);

// Campos SEM default: o patch de update é `.partial()` deles (um default em campo ausente
// sobrescreveria o valor gravado). Os defaults entram só nos schemas de criação.
const roomTypeFields = z.object({
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(2000).nullish(),
  photos: z.array(z.url()).max(20),
  baseOccupancy: z.number().int().min(1).max(50),
  maxOccupancy: z.number().int().min(1).max(50),
  basePrice: cents,
  extraAdultPrice: cents,
  extraChildPrice: cents,
  childMaxAge: z.number().int().min(0).max(17),
  guestPicksUnit: z.boolean(),
});

const roomTypeCreate = roomTypeFields.extend({
  photos: roomTypeFields.shape.photos.default([]),
  extraAdultPrice: cents.default(0),
  extraChildPrice: cents.default(0),
  childMaxAge: roomTypeFields.shape.childMaxAge.default(12),
  guestPicksUnit: z.boolean().default(false),
});

const maxAtLeastBase = {
  message: 'A ocupação máxima não pode ser menor que a ocupação base.',
  path: ['maxOccupancy'],
};

const roomTypeSchema = roomTypeCreate.refine(
  (v) => v.maxOccupancy >= v.baseOccupancy,
  maxAtLeastBase,
);

const roomFields = z.object({
  roomTypeId: z.uuid(),
  name: z.string().trim().min(1).max(40),
  floor: z.string().trim().max(20).nullish(),
  sortOrder: z.number().int().min(0).max(100000),
});

const roomCreate = roomFields.extend({ sortOrder: roomFields.shape.sortOrder.default(0) });

export type RoomTypeInput = z.input<typeof roomTypeSchema>;
export type RoomInput = z.input<typeof roomCreate>;
export type RoomTypeUpdateInput = Partial<RoomTypeInput> & { id: string };
export type RoomUpdateInput = Partial<RoomInput> & { id: string; active?: boolean };

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002';
}

async function mapUnique<T>(message: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (isUniqueViolation(error)) throw new DuplicateNameError(message);
    throw error;
  }
}

export async function createRoomType(
  headers: Headers,
  tenantSlug: string,
  rawInput: RoomTypeInput,
): Promise<{ id: string }> {
  const { userId, tenantId } = await requireMembership(headers, tenantSlug, 'settings.manage');
  const input = roomTypeSchema.parse(rawInput);
  return mapUnique(ROOM_TYPE_DUPLICATE, () =>
    withTenant(tenantId, async (tx) => {
      const created = await tx.roomType.create({
        data: { ...input, description: input.description ?? null, tenantId },
        select: { id: true },
      });
      await recordAudit(tx, {
        actorUserId: userId,
        action: 'room_type.created',
        entity: 'room_type',
        entityId: created.id,
        metadata: { name: input.name },
      });
      // Todo tipo nasce vendável: plano "Tarifa padrão" (Flexível) na mesma transação.
      await createDefaultRatePlan(tx, { tenantId, roomTypeId: created.id, actorUserId: userId });
      return created;
    }),
  );
}

export async function updateRoomType(
  headers: Headers,
  tenantSlug: string,
  rawInput: RoomTypeUpdateInput,
): Promise<void> {
  const { userId, tenantId } = await requireMembership(headers, tenantSlug, 'settings.manage');
  const { id, ...parsed } = z
    .object({ id: z.uuid() })
    .and(roomTypeFields.partial())
    .parse(rawInput);
  const patch = definedOnly(parsed);
  await mapUnique(ROOM_TYPE_DUPLICATE, () =>
    withTenant(tenantId, async (tx) => {
      const current = await tx.roomType.findFirst({ where: { id, tenantId } });
      if (!current) throw new NotFoundError();
      // O resultado mesclado precisa continuar válido (ex.: max >= base).
      // (o schema descarta as chaves que não são dele: id, tenantId, createdAt.)
      const merged = roomTypeSchema.parse({ ...current, ...patch });
      await tx.roomType.update({
        where: { id, tenantId },
        data: { ...merged, description: merged.description ?? null },
      });
      await recordAudit(tx, {
        actorUserId: userId,
        action: 'room_type.updated',
        entity: 'room_type',
        entityId: id,
        metadata: { fields: Object.keys(patch) },
      });
    }),
  );
}

export async function deleteRoomType(
  headers: Headers,
  tenantSlug: string,
  roomTypeId: string,
): Promise<void> {
  const { userId, tenantId } = await requireMembership(headers, tenantSlug, 'settings.manage');
  const id = z.uuid().parse(roomTypeId);
  await withTenant(tenantId, async (tx) => {
    const type = await tx.roomType.findFirst({ where: { id, tenantId }, select: { name: true } });
    if (!type) throw new NotFoundError();
    if ((await tx.room.count({ where: { roomTypeId: id, tenantId } })) > 0) {
      throw new RoomTypeInUseError('ROOMS');
    }
    // Só o plano padrão pode sair junto, e com audit próprio. Regras e planos extras são
    // configuração deliberada: o dono remove antes (cada remoção auditada pelo seu serviço).
    const plans = await tx.ratePlan.findMany({
      where: { roomTypeId: id, tenantId },
      select: { id: true, name: true },
    });
    const rules = await tx.priceRule.count({ where: { roomTypeId: id, tenantId } });
    if (rules > 0 || plans.length > 1) throw new RoomTypeInUseError('PRICING');
    try {
      for (const plan of plans) {
        await tx.ratePlan.delete({ where: { id: plan.id, tenantId } });
        await recordAudit(tx, {
          actorUserId: userId,
          action: 'rate_plan.deleted',
          entity: 'rate_plan',
          entityId: plan.id,
          metadata: { name: plan.name, roomTypeId: id },
        });
      }
      await tx.roomType.delete({ where: { id, tenantId } });
    } catch (error) {
      // FK RESTRICT em qualquer delete: um quarto/regra/plano criado em paralelo entre a
      // checagem e o delete, ou (Tarefa 8) uma reserva que ainda referencia o plano.
      if (isFkViolation(error)) throw new RoomTypeInUseError('REFERENCED');
      throw error;
    }
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'room_type.deleted',
      entity: 'room_type',
      entityId: id,
      metadata: { name: type.name },
    });
  });
}

export async function createRoom(
  headers: Headers,
  tenantSlug: string,
  rawInput: RoomInput,
): Promise<{ id: string }> {
  const { userId, tenantId } = await requireMembership(headers, tenantSlug, 'settings.manage');
  const input = roomCreate.parse(rawInput);
  return mapUnique(ROOM_DUPLICATE, () =>
    withTenant(tenantId, async (tx) => {
      // Sob RLS, um tipo de outro hotel é invisível.
      const type = await tx.roomType.findFirst({
        where: { id: input.roomTypeId, tenantId },
        select: { id: true },
      });
      if (!type) throw new NotFoundError();
      await assertRoomCapacity(tx, tenantId, 1);
      const created = await tx.room.create({
        data: { ...input, floor: input.floor ?? null, tenantId },
        select: { id: true },
      });
      await recordAudit(tx, {
        actorUserId: userId,
        action: 'room.created',
        entity: 'room',
        entityId: created.id,
        metadata: { name: input.name, roomTypeId: input.roomTypeId },
      });
      return created;
    }),
  );
}

export async function updateRoom(
  headers: Headers,
  tenantSlug: string,
  rawInput: RoomUpdateInput,
): Promise<void> {
  const { userId, tenantId } = await requireMembership(headers, tenantSlug, 'settings.manage');
  const { id, active, ...parsed } = z
    .object({ id: z.uuid(), active: z.boolean().optional() })
    .and(roomFields.partial())
    .parse(rawInput);
  const patch = definedOnly(parsed);
  await mapUnique(ROOM_DUPLICATE, () =>
    withTenant(tenantId, async (tx) => {
      // Serializa com a ocupação e a precificação da mudança antes de decidir
      // se o tipo enviado coincide com o tipo atual do quarto.
      if (active === false || patch.roomTypeId !== undefined) await lockRooms(tx, [id]);
      const current = await tx.room.findFirst({
        where: { id, tenantId },
        select: { id: true, roomTypeId: true, active: true },
      });
      if (!current) throw new NotFoundError();
      if (patch.roomTypeId) {
        const type = await tx.roomType.findFirst({
          where: { id: patch.roomTypeId, tenantId },
          select: { id: true },
        });
        if (!type) throw new NotFoundError();
      }
      // Estadias futuras prendem o quarto ao tipo vendido (preço, plano, lotação) e ao mapa.
      // Desativar ou trocar o tipo exige movê-las antes; o mesmo tipo é no-op e passa.
      const retype = patch.roomTypeId !== undefined && patch.roomTypeId !== current.roomTypeId;
      if (active === true && !current.active) await assertRoomCapacity(tx, tenantId, 1);
      if (active === false) await assertNoFutureStays(tx, tenantId, id, 'DEACTIVATE');
      else if (retype) await assertNoFutureStays(tx, tenantId, id, 'RETYPE');
      await tx.room.update({
        where: { id, tenantId },
        data: {
          ...patch,
          ...(patch.floor !== undefined ? { floor: patch.floor ?? null } : {}),
          ...(active !== undefined ? { active } : {}),
        },
      });
      await recordAudit(tx, {
        actorUserId: userId,
        action: 'room.updated',
        entity: 'room',
        entityId: id,
        metadata: {
          fields: Object.keys({ ...patch, ...(active !== undefined ? { active } : {}) }),
        },
      });
    }),
  );
}

/** Tipos com seus quartos; quartos por `sortOrder` e depois `name`. Exige só vínculo ao hotel. */
export async function listInventory(headers: Headers, tenantSlug: string) {
  const { tenantId } = await requireMembership(headers, tenantSlug);
  return withTenant(tenantId, (tx) =>
    tx.roomType.findMany({
      where: { tenantId },
      orderBy: { name: 'asc' },
      include: {
        rooms: { where: { tenantId }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] },
      },
    }),
  );
}
