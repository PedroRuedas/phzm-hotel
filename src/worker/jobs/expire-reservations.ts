import { expireDueReservations } from '@/modules/reservations/expire';
import { ownerQuery, type OwnerQuery } from '@/server/db/owner';

import type { JobDeps } from '../boss';

/** Expira as reservas `PENDING` com prazo vencido. O trabalho por hotel usa o papel da aplicação. */
export async function runExpireReservations(
  deps: JobDeps,
  ownerDb: OwnerQuery = ownerQuery(),
): Promise<{ expired: number; failed: number }> {
  const result = await expireDueReservations(ownerDb, deps.now());
  // As demais já expiraram; falhar aqui só faz o pg-boss registrar o problema.
  if (result.failed > 0) throw new Error(`${result.failed} reserva(s) não puderam expirar`);
  return result;
}
