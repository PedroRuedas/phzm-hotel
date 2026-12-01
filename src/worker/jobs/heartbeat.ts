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
  await db.workerHeartbeat.upsert({
    where: { id: HEARTBEAT_ROW_ID },
    create: { id: HEARTBEAT_ROW_ID, beatAt },
    update: { beatAt },
  });
}
