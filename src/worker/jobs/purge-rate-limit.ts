import { db } from '@/server/db/client';

import type { JobDeps } from '../boss';

/** Retenção dos acertos do rate limit: as janelas de limite são bem menores que isso. */
const RETENTION_MS = 24 * 3_600_000;

/** Apaga de `rate_limit_hit` os acertos com mais de 24 h. Usa o papel da aplicação (`db`). */
export async function runPurgeRateLimit(deps: JobDeps): Promise<void> {
  const cutoff = new Date(deps.now().getTime() - RETENTION_MS);
  await db.rateLimitHit.deleteMany({ where: { hitAt: { lt: cutoff } } });
}
