/**
 * Status de governança dos quartos (Limpo, Sujo, Limpando, Manutenção). Toda mudança grava um
 * `HousekeepingEvent` com de/para, origem e quem fez, na transação do chamador.
 */
import { z } from 'zod';

import type { HousekeepingSource, HousekeepingStatus } from '@/generated/prisma/enums';
import { todayIn, toDbDate } from '@/lib/dates';
import { recordAudit } from '@/modules/audit/audit';
import { NotFoundError } from '@/server/auth/errors';
import { requireMembership } from '@/server/auth/session';
import { withTenant, type TenantTx } from '@/server/db/tenant';

import { checkRoomTransition } from './rules';

export { InvalidRoomStatusChangeError, nextStatus, previousStatus } from './rules';

/**
 * Marca os quartos como Sujo (`DIRTY`), um evento por quarto que mudou. Quarto que já estava
 * sujo fica como está, sem evento. Ids repetidos contam uma vez; a ordem é a dos ids (as
 * travas de linha saem sempre na mesma ordem, sem deadlock). Devolve os quartos que mudaram.
 */
export async function markRoomsDirty(
  tx: TenantTx,
  args: {
    tenantId: string;
    roomIds: readonly string[];
    actorUserId: string | null;
    source: Extract<HousekeepingSource, 'CHECKOUT'>;
  },
): Promise<string[]> {
  const { tenantId, actorUserId, source } = args;
  const changed: string[] = [];
  for (const roomId of [...new Set(args.roomIds)].sort()) {
    // FOR UPDATE: uma mudança manual simultânea espera, e o "de" do evento é o status real.
    const [room] = await tx.$queryRaw<{ housekeepingStatus: HousekeepingStatus }[]>`
      select housekeeping_status::text as "housekeepingStatus" from room
       where id = ${roomId}::uuid and tenant_id = ${tenantId}::uuid
         for update`;
    if (!room || room.housekeepingStatus === 'DIRTY') continue;
    await tx.room.updateMany({
      where: { id: roomId, tenantId },
      data: { housekeepingStatus: 'DIRTY' },
    });
    await tx.housekeepingEvent.create({
      data: {
        tenantId,
        roomId,
        from: room.housekeepingStatus,
        to: 'DIRTY',
        source,
        actorUserId,
      },
    });
    changed.push(roomId);
  }
  return changed;
}

const setInput = z.object({
  roomId: z.uuid(),
  to: z.enum(['CLEAN', 'DIRTY', 'CLEANING', 'MAINTENANCE']),
  reason: z.string().trim().max(120).optional(),
});

export type SetRoomStatusInput = z.input<typeof setInput>;

/**
 * Muda o status de um quarto (`housekeeping.update`: Limpeza, Recepção, gerente e dono).
 * Trava a linha do quarto: o "de" do evento é o status real, e dois toques seguidos no mesmo
 * botão viram um só (pedir o status em que o quarto já está não grava nada). O audit leva só
 * de/para; o motivo (texto livre) fica no evento.
 */
export async function setRoomStatus(
  headers: Headers,
  tenantSlug: string,
  rawInput: SetRoomStatusInput,
): Promise<{ from: HousekeepingStatus; to: HousekeepingStatus; changed: boolean }> {
  const { userId, tenantId } = await requireMembership(headers, tenantSlug, 'housekeeping.update');
  const input = setInput.parse(rawInput);
  return withTenant(tenantId, async (tx) => {
    const [room] = await tx.$queryRaw<{ housekeepingStatus: HousekeepingStatus }[]>`
      select housekeeping_status::text as "housekeepingStatus" from room
       where id = ${input.roomId}::uuid and tenant_id = ${tenantId}::uuid and active
         for update`;
    if (!room) throw new NotFoundError('Não encontramos esse quarto. Atualize a tela.');
    const from = room.housekeepingStatus;
    if (from === input.to) return { from, to: input.to, changed: false };
    checkRoomTransition(from, input.to, input.reason);
    const reason = input.to === 'MAINTENANCE' ? input.reason : undefined;
    await tx.room.updateMany({
      where: { id: input.roomId, tenantId },
      data: { housekeepingStatus: input.to },
    });
    await tx.housekeepingEvent.create({
      data: {
        tenantId,
        roomId: input.roomId,
        from,
        to: input.to,
        reason: reason ?? null,
        source: 'MANUAL',
        actorUserId: userId,
      },
    });
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'housekeeping.status_changed',
      entity: 'room',
      entityId: input.roomId,
      metadata: { from, to: input.to },
    });
    return { from, to: input.to, changed: true };
  });
}

export interface BoardRoom {
  roomId: string;
  name: string;
  floor: string | null;
  maintenanceReason: string | null;
  leavesToday: boolean;
  arrivesToday: boolean;
}

export interface HousekeepingBoard {
  groups: Record<HousekeepingStatus, BoardRoom[]>;
}

/**
 * Quadro da Limpeza: quartos ativos por status, com "sai hoje" e "chega hoje" no fuso do
 * hotel. Nenhum dado de hóspede sai daqui (a consulta nem lê hóspede ou reserva além do
 * status e das datas da estadia).
 */
export async function housekeepingBoard(
  headers: Headers,
  tenantSlug: string,
  now: Date,
): Promise<HousekeepingBoard> {
  // Leitura: o painel suspenso fica só para consulta (D4).
  const { tenantId } = await requireMembership(headers, tenantSlug, 'housekeeping.update', {
    allowWhenSuspended: true,
  });
  return withTenant(tenantId, async (tx) => {
    const tenant = await tx.tenant.findUnique({
      where: { id: tenantId },
      select: { timezone: true },
    });
    if (!tenant) throw new NotFoundError();
    const today = toDbDate(todayIn(tenant.timezone, now));
    const [rooms, leaving, arriving] = await Promise.all([
      tx.room.findMany({
        where: { tenantId, active: true },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        select: {
          id: true,
          name: true,
          floor: true,
          housekeepingStatus: true,
          housekeepingEvents: {
            where: { tenantId, to: 'MAINTENANCE' },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: 1,
            select: { reason: true },
          },
        },
      }),
      tx.stay.findMany({
        where: { tenantId, checkOut: today, reservation: { status: 'CHECKED_IN' } },
        select: { roomId: true },
      }),
      tx.stay.findMany({
        where: {
          tenantId,
          checkIn: today,
          reservation: { status: { in: ['PENDING', 'CONFIRMED'] } },
        },
        select: { roomId: true },
      }),
    ]);
    const leaves = new Set(leaving.map((s) => s.roomId));
    const arrives = new Set(arriving.map((s) => s.roomId));
    const groups: HousekeepingBoard['groups'] = {
      DIRTY: [],
      CLEANING: [],
      CLEAN: [],
      MAINTENANCE: [],
    };
    for (const room of rooms) {
      groups[room.housekeepingStatus].push({
        roomId: room.id,
        name: room.name,
        floor: room.floor,
        maintenanceReason:
          room.housekeepingStatus === 'MAINTENANCE'
            ? (room.housekeepingEvents[0]?.reason ?? null)
            : null,
        leavesToday: leaves.has(room.id),
        arrivesToday: arrives.has(room.id),
      });
    }
    return { groups };
  });
}
