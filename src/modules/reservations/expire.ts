/**
 * Expiração das reservas `PENDING` cujo prazo do sinal venceu (job a cada minuto).
 *
 * A descoberta dos hotéis com reserva vencida é global, pela conexão owner, e devolve só ids
 * de tenant. O trabalho de cada hotel roda em `withTenant` (papel da aplicação + RLS).
 *
 * Corrida com `confirmDeposit`: as duas partes travam a linha da reserva (FOR UPDATE). Aqui o
 * filtro `status = 'PENDING' AND hold_expires_at <= now` faz parte da própria consulta
 * travada; se a confirmação ganhou, a linha já é `CONFIRMED` sem prazo e não volta. Se o job
 * ganhou, a confirmação lê `EXPIRED` e reocupa os quartos (ou recusa, se tomados).
 */
import { recordAudit } from '@/modules/audit/audit';
import type { OwnerQuery } from '@/server/db/owner';
import { withTenant, type TenantTx } from '@/server/db/tenant';

import { release } from './occupancy';

/** Expira, dentro de um tenant, uma reserva se ela ainda estiver vencida depois da trava. */
async function expireOne(
  tx: TenantTx,
  tenantId: string,
  reservationId: string,
  now: Date,
): Promise<boolean> {
  const locked = await tx.$queryRaw<{ code: string }[]>`
    select code from reservation
     where id = ${reservationId}::uuid and tenant_id = ${tenantId}::uuid
       and status = 'PENDING' and hold_expires_at <= ${now}::timestamptz
       for update`;
  const row = locked[0];
  // Confirmada, cancelada ou já expirada por outro caminho entre a descoberta e a trava.
  if (!row) return false;

  const stays = await tx.stay.findMany({
    where: { tenantId, reservationId },
    orderBy: { id: 'asc' },
    select: { id: true },
  });
  for (const stay of stays) await release(tx, { tenantId, stayId: stay.id });
  await tx.reservation.updateMany({
    where: { id: reservationId, tenantId },
    data: { status: 'EXPIRED' },
  });
  await recordAudit(tx, {
    actorUserId: null,
    action: 'reservation.expired',
    entity: 'reservation',
    entityId: reservationId,
    metadata: { code: row.code },
  });
  return true;
}

/** Expira as `PENDING` com prazo vencido em `now`, hotel a hotel. Devolve quantas expirou e quantas falharam. */
export async function expireDueReservations(
  ownerDb: OwnerQuery,
  now: Date,
): Promise<{ expired: number; failed: number }> {
  const { rows: tenants } = await ownerDb.query<{ tenant_id: string }>(
    `select distinct tenant_id from reservation
      where status = 'PENDING' and hold_expires_at <= $1`,
    [now],
  );

  let expired = 0;
  let failed = 0;
  for (const { tenant_id: tenantId } of tenants) {
    // Uma transação por reserva: uma recusa não desfaz as que já expiraram, e a trava
    // da reserva fica o mínimo possível.
    const due = await withTenant(
      tenantId,
      (tx) =>
        tx.$queryRaw<{ id: string }[]>`
        select id from reservation
         where tenant_id = ${tenantId}::uuid and status = 'PENDING'
           and hold_expires_at <= ${now}::timestamptz
         order by hold_expires_at, id`,
    );
    for (const { id } of due) {
      try {
        if (await withTenant(tenantId, (tx) => expireOne(tx, tenantId, id, now))) expired += 1;
      } catch (error) {
        // Uma reserva com erro não pode travar a expiração das outras (nem a dos outros hotéis).
        failed += 1;
        console.error(
          JSON.stringify({
            event: 'reservation.expire_failed',
            tenantId,
            reservationId: id,
            error: error instanceof Error ? error.name : 'unknown',
          }),
        );
      }
    }
  }
  return { expired, failed };
}
