/**
 * Status de governança dos quartos (Limpo, Sujo, Limpando, Manutenção). Toda mudança grava um
 * `HousekeepingEvent` com de/para, origem e quem fez, na transação do chamador.
 */
import type { HousekeepingSource, HousekeepingStatus } from '@/generated/prisma/enums';
import type { TenantTx } from '@/server/db/tenant';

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
