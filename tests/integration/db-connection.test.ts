import pg from 'pg';
import { describe, expect, it } from 'vitest';

import { ownerUrl } from '../setup/db';

describe('conexão com o Postgres de teste', () => {
  it('conecta e reporta PostgreSQL 17', async () => {
    const client = new pg.Client(ownerUrl());
    await client.connect();
    try {
      const { rows } = await client.query<{ version: string }>('select version()');
      expect(rows[0]?.version).toContain('PostgreSQL 17');
    } finally {
      await client.end();
    }
  });

  it('suporta a extensão btree_gist', async () => {
    const client = new pg.Client(ownerUrl());
    await client.connect();
    try {
      await expect(
        client.query('create extension if not exists btree_gist'),
      ).resolves.toBeDefined();
    } finally {
      await client.end();
    }
  });
});
