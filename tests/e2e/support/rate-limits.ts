import pg from 'pg';

import { e2eOwnerUrl } from './db-urls';

/**
 * Todo login do E2E sai do mesmo IP local, então os contadores de `signin:ip:*` (20 por janela),
 * `signup:ip:*` e `reset:ip:*` (esqueci minha senha) são compartilhados pela suíte inteira e
 * estouram conforme a ordem dos specs. Cada spec que entra ou cria conta pela interface zera esses
 * contadores (só no banco do E2E).
 */
export async function resetAuthRateLimits(db: pg.Client): Promise<void> {
  await db.query(
    `delete from rate_limit_hit where key like 'signin:%' or key like 'signup:%' or key like 'reset:%'`,
  );
}

/** Variante para specs sem conexão própria com o banco. */
export async function resetAuthRateLimitsStandalone(): Promise<void> {
  const db = new pg.Client(e2eOwnerUrl());
  await db.connect();
  try {
    await resetAuthRateLimits(db);
  } finally {
    await db.end();
  }
}
