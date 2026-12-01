import pg from 'pg';

/**
 * Equivalente idempotente de scripts/db-setup.sql, para uso em testes e CI:
 * garante o papel de grupo `phzm_app` e o login `phzm_web` (sem superuser,
 * sem BYPASSRLS) com a senha dada.
 */
export async function ensureAppLogin(ownerUrl: string, password: string): Promise<void> {
  const client = new pg.Client(ownerUrl);
  await client.connect();
  try {
    await client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'phzm_app') THEN
          CREATE ROLE phzm_app NOLOGIN NOSUPERUSER NOBYPASSRLS;
        END IF;
      END
      $$`);

    const { rows } = await client.query<{ exists: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'phzm_web') AS exists`,
    );
    const verb = rows[0]?.exists ? 'ALTER' : 'CREATE';
    // CREATE/ALTER ROLE não aceitam parâmetros: o literal é montado com format(%L).
    const { rows: stmt } = await client.query<{ sql: string }>(
      `SELECT format('${verb} ROLE phzm_web LOGIN PASSWORD %L NOSUPERUSER NOBYPASSRLS', $1::text) AS sql`,
      [password],
    );
    await client.query(stmt[0]!.sql);
    await client.query('GRANT phzm_app TO phzm_web');
  } finally {
    await client.end();
  }
}
