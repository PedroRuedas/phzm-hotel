import { db } from '@/server/db/client';

import type { JobDeps } from '../boss';

/** Id da linha única de `worker_heartbeat`. */
const HEARTBEAT_ROW_ID = 1;

/**
 * Grava o instante do último batimento. Usa o papel da aplicação (`db`): handlers
 * nunca usam a conexão owner, que é só do pg-boss.
 */
export async function runHeartbeat(deps: JobDeps): Promise<void> {
  const beatAt = deps.now();
  // SQL cru com ISO (UTC) de propósito: o Prisma com adapter-pg serializa Date
  // sem fuso e o Postgres o reinterpreta no fuso da sessão, deslocando o instante.
  await db.$executeRaw`
    insert into worker_heartbeat (id, beat_at) values (${HEARTBEAT_ROW_ID}, ${beatAt.toISOString()}::timestamptz)
    on conflict (id) do update set beat_at = excluded.beat_at`;
}
