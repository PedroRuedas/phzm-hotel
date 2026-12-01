import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { PrismaClient } from '@/generated/prisma/client';
import { createPrismaClient, db } from '@/server/db/client';
import { consumeRateLimit } from '@/server/security/rate-limit';

import { ownerUrl } from '../setup/db';
import { createTenantAsOwner, deleteTenantAsOwner } from '../setup/factories';

/**
 * O @prisma/adapter-pg 7.x serializa Date como texto sem fuso e relê timestamptz
 * trocando o offset por +00:00: só acerta numa sessão em UTC. Estes testes fixam
 * o fuso do banco num valor não-UTC e conferem o instante gravado por uma
 * consulta `pg` independente, nunca só relendo pelo Prisma.
 */
const NON_UTC_ZONE = 'America/Sao_Paulo';
const INSTANT = new Date('2026-12-31T12:00:00.000Z');

function databaseName(url: string): string {
  return new URL(url).pathname.slice(1);
}

async function storedUtc(owner: pg.Client, sql: string, params: unknown[]): Promise<string> {
  const { rows } = await owner.query<{ utc: string }>(sql, params);
  return rows[0]!.utc;
}

const UTC_FORMAT = `'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`;

describe('timestamptz com o fuso padrão do banco', () => {
  it('Date gravado pelo Prisma guarda o mesmo instante (lido por pg independente)', async () => {
    const owner = new pg.Client(ownerUrl());
    await owner.connect();
    const prisma = createPrismaClient(ownerUrl());
    const { id } = await createTenantAsOwner(owner);
    try {
      await prisma.tenant.update({ where: { id }, data: { trialEndsAt: INSTANT } });
      const utc = await storedUtc(
        owner,
        `select to_char(trial_ends_at at time zone 'UTC', ${UTC_FORMAT}) as utc from tenant where id = $1`,
        [id],
      );
      expect(utc).toBe(INSTANT.toISOString());
    } finally {
      await deleteTenantAsOwner(owner, id);
      await owner.end();
      await prisma.$disconnect();
    }
  });
});

describe('timestamptz com o fuso do banco fora de UTC', () => {
  let owner: pg.Client;
  let ownerPrisma: PrismaClient;
  let tenantId: string;
  const rateKeys: string[] = [];

  beforeAll(async () => {
    const admin = new pg.Client(ownerUrl());
    await admin.connect();
    // Vale para toda sessão aberta depois disto (os arquivos de integração rodam em série).
    await admin.query(
      `ALTER DATABASE ${databaseName(ownerUrl())} SET timezone = '${NON_UTC_ZONE}'`,
    );
    await admin.end();

    owner = new pg.Client(ownerUrl());
    await owner.connect();
    ownerPrisma = createPrismaClient(ownerUrl());
    ({ id: tenantId } = await createTenantAsOwner(owner));
  });

  afterAll(async () => {
    await owner.query('delete from rate_limit_hit where key = any($1)', [rateKeys]);
    await deleteTenantAsOwner(owner, tenantId);
    await owner.query(`ALTER DATABASE ${databaseName(ownerUrl())} RESET timezone`);
    await owner.end();
    await ownerPrisma.$disconnect();
    await db.$disconnect();
  });

  it('pré-condição: uma sessão comum herda o fuso não-UTC', async () => {
    const probe = new pg.Client(ownerUrl());
    await probe.connect();
    const { rows } = await probe.query<{ TimeZone: string }>('show timezone');
    await probe.end();
    expect(rows[0]!.TimeZone).toBe(NON_UTC_ZONE);
  });

  it('as sessões do Prisma rodam em UTC', async () => {
    const rows = await ownerPrisma.$queryRaw<
      { tz: string }[]
    >`select current_setting('TimeZone') as tz`;
    expect(rows[0]!.tz).toBe('UTC');
  });

  it('Date gravado pelo Prisma guarda o mesmo instante (lido por pg independente)', async () => {
    await ownerPrisma.tenant.update({ where: { id: tenantId }, data: { trialEndsAt: INSTANT } });

    const utc = await storedUtc(
      owner,
      `select to_char(trial_ends_at at time zone 'UTC', ${UTC_FORMAT}) as utc from tenant where id = $1`,
      [tenantId],
    );
    expect(utc).toBe(INSTANT.toISOString());
  });

  it('o Prisma lê o instante correto de um valor gravado fora dele', async () => {
    await owner.query(`update tenant set trial_ends_at = '2026-12-31T12:00:00Z' where id = $1`, [
      tenantId,
    ]);

    const tenant = await ownerPrisma.tenant.findUniqueOrThrow({ where: { id: tenantId } });
    expect(tenant.trialEndsAt.toISOString()).toBe(INSTANT.toISOString());
  });

  it('rate limit: um hit gravado fora do Prisma conta na janela pelo instante absoluto', async () => {
    const key = `test:tz:${randomUUID()}`;
    rateKeys.push(key);
    // Hit às 12:00:00Z; consulta às 12:00:30Z com janela de 60 s e limite 1.
    await owner.query(
      `insert into rate_limit_hit (key, hit_at) values ($1, '2026-12-31T12:00:00Z')`,
      [key],
    );

    const result = await consumeRateLimit(key, 1, 60, new Date('2026-12-31T12:00:30.000Z'));

    expect(result).toEqual({ allowed: false, retryAfterSeconds: 30 });
  });

  it('rate limit: o hit gravado guarda o instante de `now`', async () => {
    const key = `test:tz:${randomUUID()}`;
    rateKeys.push(key);

    await consumeRateLimit(key, 1, 60, INSTANT);

    const utc = await storedUtc(
      owner,
      `select to_char(hit_at at time zone 'UTC', ${UTC_FORMAT}) as utc from rate_limit_hit where key = $1`,
      [key],
    );
    expect(utc).toBe(INSTANT.toISOString());
  });
});
