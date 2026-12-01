import { PrismaPg } from '@prisma/adapter-pg';

import { PrismaClient } from '@/generated/prisma/client';

import { withUtcSession } from './utc-session';

export interface PoolOptions {
  /** Tamanho máximo do pool de conexões (padrão do `pg`: 10). */
  max?: number;
}

/** Toda sessão do Prisma abre em UTC: o adapter-pg só acerta timestamptz assim (ver utc-session.ts). */
export function createPrismaClient(url: string, pool: PoolOptions = {}): PrismaClient {
  return new PrismaClient({
    adapter: new PrismaPg({ connectionString: withUtcSession(url), ...pool }),
  });
}

const globalForDb = globalThis as unknown as { __phzmDb?: PrismaClient };

function getDb(): PrismaClient {
  if (globalForDb.__phzmDb) return globalForDb.__phzmDb;
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error('DATABASE_URL não definida (papel da aplicação, phzm_web).');
  }
  const client = createPrismaClient(url);
  // Em produção não cacheia em globalThis; o módulo em si já é singleton.
  if (process.env.NODE_ENV !== 'production') globalForDb.__phzmDb = client;
  return client;
}

let productionClient: PrismaClient | undefined;

/**
 * Cliente da aplicação (papel `phzm_web`, via DATABASE_URL). Criado de forma
 * preguiçosa no primeiro uso, para importar o módulo não exigir a variável.
 */
export const db: PrismaClient = new Proxy({} as PrismaClient, {
  get(_target, prop) {
    const client = process.env.NODE_ENV === 'production' ? (productionClient ??= getDb()) : getDb();
    const value: unknown = Reflect.get(client, prop, client);
    return typeof value === 'function' ? value.bind(client) : value;
  },
});
