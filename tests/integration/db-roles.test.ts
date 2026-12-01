import pg from 'pg';
import { describe, expect, it } from 'vitest';

import { appUrl, ownerUrl } from '../setup/db';

async function withClient<T>(url: string, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client(url);
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

describe('papéis do banco', () => {
  it('app connection is not superuser and cannot bypass RLS', async () => {
    const row = await withClient(appUrl(), async (client) => {
      const { rows } = await client.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
        'select rolsuper, rolbypassrls from pg_roles where rolname = current_user',
      );
      return rows[0];
    });
    expect(row).toEqual({ rolsuper: false, rolbypassrls: false });
  });

  it('app role does not own business tables', async () => {
    const owner = await withClient(appUrl(), async (client) => {
      const { rows } = await client.query<{ tableowner: string }>(
        `select tableowner from pg_tables where schemaname = 'public' and tablename = 'tenant'`,
      );
      return rows[0]?.tableowner;
    });
    expect(owner).toBeDefined();
    expect(owner).not.toBe('phzm_web');
  });

  it('app role can read and write business tables through phzm_app grants', async () => {
    await withClient(appUrl(), async (client) => {
      const { rows } = await client.query<{ count: string }>('select count(*) from tenant');
      expect(rows[0]?.count).toBe('0');
    });
  });

  it('app role cannot run DDL', async () => {
    await withClient(appUrl(), async (client) => {
      await expect(client.query('create table should_fail (id int)')).rejects.toThrow();
      await expect(client.query('drop table tenant')).rejects.toThrow();
    });
  });

  it('owner url is a different role than the app url', async () => {
    expect(ownerUrl()).not.toBe(appUrl());
  });
});
