import type { TenantTx } from '@/server/db/tenant';

/**
 * Serializa até o fim da transação as escritas de ocupação ativa, a desativação e a troca
 * de tipo de quarto.
 *
 * Sem isso, duas inserções concorrentes que se sobrepõem podem se enxergar como "em
 * andamento" na checagem da EXCLUDE e esperar uma pela outra: o Postgres resolve com
 * 40P01 (deadlock) só depois de `deadlock_timeout` (1 s), e uma fila de dez disputas passa
 * do timeout de 5 s da transação interativa do Prisma (reproduzido no teste de 10
 * concorrentes). Com o lock, quem chega depois espera o primeiro terminar e então recebe
 * 23P01 limpo (ou consegue, se o primeiro desistiu).
 *
 * Deve ser pego FORA de savepoint (um rollback do savepoint o soltaria antes da hora).
 * Quem toca mais de um quarto na mesma transação passa todos de uma vez: a ordenação dos
 * ids evita deadlock entre dois desses chamadores. Módulo próprio para o inventário usar
 * sem importar o serviço de ocupação.
 */
export async function lockRooms(tx: TenantTx, roomIds: readonly string[]): Promise<void> {
  for (const roomId of [...new Set(roomIds)].sort()) {
    await tx.$executeRaw`select pg_advisory_xact_lock(hashtextextended(${`room_occupancy:${roomId}`}::text, 0))`;
  }
}
