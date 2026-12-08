/**
 * Bloqueios de manutenção: tiram um quarto de venda por um período (sem hóspede). Só o
 * `MAINTENANCE` é criado e removido aqui; o `EXTERNAL` (iCal) é da Fase 4 e quem o remove é
 * o sync. A ocupação (`room_occupancy`) é a mesma trava anti-overbooking das estadias.
 */
import { z } from 'zod';

import { diffDays, fromDbDate, toDbDate, type LocalDate } from '@/lib/dates';
import { recordAudit } from '@/modules/audit/audit';
import { NotFoundError } from '@/server/auth/errors';
import { requireMembership } from '@/server/auth/session';
import { withTenant, type TenantTx } from '@/server/db/tenant';

import { occupy } from './occupancy';
import { lockRooms } from './room-lock';
import { isLocalDate, localDate, mapConflict } from './shared';

/** Bloqueio `EXTERNAL` (iCal) não se remove à mão: quem o tira é a sincronização. */
export class ExternalBlockError extends Error {
  readonly code = 'EXTERNAL_BLOCK' as const;
  constructor(readonly blockId: string) {
    super('Bloqueios externos são removidos pela sincronização do calendário.');
    this.name = 'ExternalBlockError';
  }
}

/** Teto de dias de um bloqueio: evita um bloqueio de anos por engano. */
const MAX_BLOCK_DAYS = 365;

/** O refine do objeto roda mesmo com data inválida (já apontada pelo `localDate`): não lança. */
function withinMaxDays(start: string, end: string): boolean {
  if (!isLocalDate(start) || !isLocalDate(end) || end <= start) return true;
  return diffDays(start as LocalDate, end as LocalDate) <= MAX_BLOCK_DAYS;
}

const blockInput = z
  .object({
    roomId: z.uuid(),
    startDate: localDate,
    endDate: localDate,
    /** Vazio ou só espaços vira "sem motivo". */
    reason: z
      .string()
      .trim()
      .max(500)
      .optional()
      .transform((s) => (s ? s : undefined)),
  })
  .refine((v) => v.endDate > v.startDate, {
    message: 'A data final deve ser depois da inicial.',
    path: ['endDate'],
  })
  .refine((v) => withinMaxDays(v.startDate, v.endDate), {
    message: `Um bloqueio pode ter no máximo ${MAX_BLOCK_DAYS} dias.`,
    path: ['endDate'],
  });

const removeInput = z.object({ blockId: z.uuid() });

export type CreateBlockInput = z.input<typeof blockInput>;
export type RemoveBlockInput = z.input<typeof removeInput>;

/**
 * Cria o bloqueio de manutenção e a ocupação, e audita `block.created` (exige
 * `reservations.write`). `RoomUnavailableError` se o quarto tem estadia/bloqueio nas datas,
 * `RoomInactiveError` se desativado, `NotFoundError` se o quarto não é do hotel. Falhou, não
 * sobra nada: o bloqueio e a ocupação nascem na mesma transação.
 */
export async function createBlock(
  headers: Headers,
  tenantSlug: string,
  rawInput: CreateBlockInput,
): Promise<{ blockId: string }> {
  const { userId, tenantId } = await requireMembership(headers, tenantSlug, 'reservations.write');
  const input = blockInput.parse(rawInput);
  try {
    return await withTenant(tenantId, async (tx) => {
      return writeMaintenanceBlock(tx, { tenantId, userId, input });
    });
  } catch (error) {
    throw mapConflict(error);
  }
}

/** Grava o bloqueio, a ocupação e a auditoria em uma transação já aberta. */
export async function writeMaintenanceBlock(
  tx: TenantTx,
  {
    tenantId,
    userId,
    input: rawInput,
  }: { tenantId: string; userId: string; input: CreateBlockInput },
): Promise<{ blockId: string }> {
  const input = blockInput.parse(rawInput);
  const room = await tx.room.findFirst({
    where: { id: input.roomId, tenantId },
    select: { id: true },
  });
  if (!room) throw new NotFoundError();
  // Contrato de `occupy`: o dono (bloqueio) existe antes, com quarto e datas idênticos.
  const block = await tx.block.create({
    data: {
      tenantId,
      roomId: input.roomId,
      kind: 'MAINTENANCE',
      startDate: toDbDate(input.startDate),
      endDate: toDbDate(input.endDate),
      reason: input.reason ?? null,
      createdByUserId: userId,
    },
    select: { id: true },
  });
  await occupy(tx, {
    tenantId,
    roomId: input.roomId,
    startDate: input.startDate,
    endDate: input.endDate,
    kind: 'BLOCK',
    blockId: block.id,
  });
  await recordAudit(tx, {
    actorUserId: userId,
    action: 'block.created',
    entity: 'block',
    entityId: block.id,
    metadata: {
      roomId: input.roomId,
      startDate: input.startDate,
      endDate: input.endDate,
      reason: input.reason ?? null,
    },
  });
  return { blockId: block.id };
}

/**
 * Remove o bloqueio de manutenção e audita `block.removed` (exige `reservations.write`).
 * `EXTERNAL` → `ExternalBlockError` (é removido pelo sync do iCal); bloqueio de outro hotel ou
 * inexistente → `NotFoundError`. Nada muda em caso de recusa.
 */
export async function removeBlock(
  headers: Headers,
  tenantSlug: string,
  rawInput: RemoveBlockInput,
): Promise<void> {
  const { userId, tenantId } = await requireMembership(headers, tenantSlug, 'reservations.write');
  const { blockId } = removeInput.parse(rawInput);
  try {
    await withTenant(tenantId, async (tx) => {
      const found = await tx.block.findFirst({
        where: { id: blockId, tenantId },
        select: { roomId: true },
      });
      if (!found) throw new NotFoundError();
      // Mesmo lock de quem grava ocupação no quarto; relê o bloqueio já com o lock pego.
      await lockRooms(tx, [found.roomId]);
      const block = await tx.block.findFirst({
        where: { id: blockId, tenantId },
        select: { roomId: true, kind: true, startDate: true, endDate: true, reason: true },
      });
      if (!block) throw new NotFoundError();
      if (block.kind !== 'MAINTENANCE') {
        throw new ExternalBlockError(blockId);
      }
      // ÚNICO DELETE direto de room_occupancy permitido: a FK de 5 colunas para o bloqueio é
      // ON DELETE RESTRICT, então `release` (active=false) não basta: a linha, mesmo inativa,
      // impediria apagar o bloqueio. Um bloqueio apagado não deixa histórico de ocupação.
      await tx.roomOccupancy.deleteMany({
        where: { tenantId, blockId },
      });
      await tx.block.deleteMany({ where: { id: blockId, tenantId } });
      await recordAudit(tx, {
        actorUserId: userId,
        action: 'block.removed',
        entity: 'block',
        entityId: blockId,
        metadata: {
          roomId: block.roomId,
          startDate: fromDbDate(block.startDate),
          endDate: fromDbDate(block.endDate),
          reason: block.reason,
        },
      });
    });
  } catch (error) {
    throw mapConflict(error);
  }
}
