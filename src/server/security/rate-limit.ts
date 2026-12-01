import { db } from '@/server/db/client';

export class RateLimitedError extends Error {
  readonly code = 'RATE_LIMITED' as const;
  constructor(
    readonly retryAfterSeconds: number,
    message = 'Muitas tentativas. Tente novamente em alguns minutos.',
  ) {
    super(message);
    this.name = 'RateLimitedError';
  }
}

/**
 * Janela deslizante em Postgres (tabela global rate_limit_hit). Numa transação:
 * apaga os hits da chave fora da janela, conta e só grava um novo hit se ainda
 * couber. Tentativa bloqueada não conta.
 */
export async function consumeRateLimit(
  key: string,
  limit: number,
  windowSeconds: number,
  now: Date = new Date(),
): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
  const windowStart = new Date(now.getTime() - windowSeconds * 1000);
  return db.$transaction(async (tx) => {
    // Serializa por chave: sem isso, em READ COMMITTED, duas transações contam
    // antes de qualquer uma inserir e as duas passam (estoura o limite).
    await tx.$executeRaw`select pg_advisory_xact_lock(hashtext(${key}))`;
    await tx.$executeRaw`delete from rate_limit_hit where key = ${key} and hit_at <= ${windowStart}`;
    const rows = await tx.$queryRaw<{ n: number; oldest: Date | null }[]>`
      select count(*)::int as n, min(hit_at) as oldest from rate_limit_hit where key = ${key}`;
    const count = rows[0]?.n ?? 0;
    if (count < limit) {
      await tx.$executeRaw`insert into rate_limit_hit (key, hit_at) values (${key}, ${now})`;
      return { allowed: true, retryAfterSeconds: 0 };
    }
    const oldest = rows[0]?.oldest ?? now;
    const retryAfterMs = oldest.getTime() + windowSeconds * 1000 - now.getTime();
    return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)) };
  });
}
