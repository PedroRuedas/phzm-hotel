import type { PrismaClient } from '@/generated/prisma/client';

import { createPrismaClient } from './client';

/** O que um job entre tenants precisa da conexão owner: só uma consulta. */
export interface OwnerQuery {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: R[] }>;
}

let ownerClient: PrismaClient | undefined;

/**
 * Consulta pela conexão owner (DATABASE_URL_OWNER), que enxerga todos os tenants. Só para
 * descobrir quais hotéis têm trabalho; o trabalho em si roda em `withTenant`. Usa o Prisma,
 * que é dependência de produção (o `pg` puro é só de desenvolvimento).
 */
export function ownerQuery(): OwnerQuery {
  const url = process.env.DATABASE_URL_OWNER;
  if (!url) throw new Error('DATABASE_URL_OWNER não definida (o worker exige o papel owner).');
  const client = (ownerClient ??= createPrismaClient(url, { max: 2 }));
  return {
    async query<R extends Record<string, unknown>>(text: string, values: unknown[] = []) {
      return { rows: await client.$queryRawUnsafe<R[]>(text, ...values) };
    },
  };
}

/** Encerra a conexão owner (no desligamento do worker). */
export async function closeOwner(): Promise<void> {
  const client = ownerClient;
  ownerClient = undefined;
  if (client) await client.$disconnect();
}
