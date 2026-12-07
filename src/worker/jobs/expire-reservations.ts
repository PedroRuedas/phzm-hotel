import { expireDueReservations } from '@/modules/reservations/expire';
import { ownerQuery, type OwnerQuery } from '@/server/db/owner';

import type { JobDeps } from '../boss';

/** Expira as reservas `PENDING` com prazo vencido. O trabalho por hotel usa o papel da aplicação. */
export async function runExpireReservations(
  deps: JobDeps,
  ownerDb: OwnerQuery = ownerQuery(),
): Promise<{ expired: number }> {
  return expireDueReservations(ownerDb, deps.now());
}
