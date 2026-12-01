import type { PrismaClient } from '@/generated/prisma/client';

import { db } from './db/client';

/** Heartbeat mais velho que isto (ou ausente) deixa o worker como `stale`. */
export const WORKER_STALE_AFTER_MS = 3 * 60_000;
/** Tempo máximo para o banco responder antes de contar como `down`. */
const DB_TIMEOUT_MS = 3_000;
const HEARTBEAT_ROW_ID = 1;

export interface HealthBody {
  ok: boolean;
  db: 'up' | 'down';
  worker: 'up' | 'stale';
}

export interface HealthResult {
  /** 200 com o banco no ar (mesmo com o worker `stale`); 503 com o banco fora. */
  status: 200 | 503;
  body: HealthBody;
}

export interface HealthOptions {
  now?: () => Date;
  client?: PrismaClient;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Estado público do sistema: sem autenticação e sem nenhum segredo na saída. */
export async function buildHealth(options: HealthOptions = {}): Promise<HealthResult> {
  const now = options.now ?? (() => new Date());
  const client = options.client ?? db;

  try {
    const beat = await withTimeout(
      client.workerHeartbeat.findUnique({ where: { id: HEARTBEAT_ROW_ID } }),
      DB_TIMEOUT_MS,
    );
    const fresh = beat !== null && now().getTime() - beat.beatAt.getTime() < WORKER_STALE_AFTER_MS;
    return { status: 200, body: { ok: true, db: 'up', worker: fresh ? 'up' : 'stale' } };
  } catch (err) {
    // Só no log do servidor: a resposta pública continua sem texto de erro.
    console.error('[health] db check failed:', err instanceof Error ? err.message : err);
    return { status: 503, body: { ok: false, db: 'down', worker: 'stale' } };
  }
}
