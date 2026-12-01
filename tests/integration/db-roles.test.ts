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

  it('app role can insert, update and delete through phzm_app grants', async () => {
    // `verification` não tem RLS: prova os grants DML sem depender de contexto de tenant.
    await withClient(appUrl(), async (client) => {
      const id = `roles-test-${Date.now()}`;
      await client.query(
        `insert into verification (id, identifier, value, expires_at, updated_at)
         values ($1, 'x', 'v1', now() + interval '1 day', now())`,
        [id],
      );
      try {
        const upd = await client.query(`update verification set value = 'v2' where id = $1`, [id]);
        expect(upd.rowCount).toBe(1);
        const sel = await client.query<{ value: string }>(
          'select value from verification where id = $1',
          [id],
        );
        expect(sel.rows[0]?.value).toBe('v2');
      } finally {
        const del = await client.query('delete from verification where id = $1', [id]);
        expect(del.rowCount).toBe(1);
      }
    });
  });

  it('app role cannot run DDL', async () => {
    await withClient(appUrl(), async (client) => {
      await expect(client.query('create table should_fail (id int)')).rejects.toThrow();
      await expect(client.query('drop table tenant')).rejects.toThrow();
    });
  });

  it('owner and app connections are distinct database roles', async () => {
    const [ownerRole, appRole] = await Promise.all(
      [ownerUrl(), appUrl()].map((url) =>
        withClient(url, async (client) => {
          const { rows } = await client.query<{ u: string }>('select current_user as u');
          return rows[0]?.u;
        }),
      ),
    );
    expect(ownerRole).toBeDefined();
    expect(appRole).toBe('phzm_web');
    expect(ownerRole).not.toBe(appRole);
  });
});
