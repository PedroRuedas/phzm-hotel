import { describe, expect, it } from 'vitest';

import { redactMigrationOutput } from '../../scripts/release.mjs';

describe('logs da migração do release', () => {
  it('oculta o endereço do banco e mantém as mensagens de progresso e erro', () => {
    const url = 'postgresql://owner:password@host.internal:5432/phzm';
    const output = [
      'Datasource "db": PostgreSQL database "phzm", schema "public" at "host.internal:5432"',
      'Applying migration 20261221_init',
      "Error: P1001: Can't reach database server at `host.internal:5432`",
    ].join('\n');
    expect(redactMigrationOutput(output, url)).toBe(
      [
        'Datasource "db": PostgreSQL database "phzm", schema "public" at "[oculto]"',
        'Applying migration 20261221_init',
        "Error: P1001: Can't reach database server at `[oculto]`",
      ].join('\n'),
    );
  });
  it('oculta o endereço e as URLs sem apagar postgres dos nomes e mensagens', () => {
    const url = 'postgresql://postgres:secret@postgres:5432/phzm';
    const lines = [
      'Datasource "db": PostgreSQL database "phzm", schema "public" at "postgres:5432"',
      'user postgres',
      'Error: cannot reach postgres:5432.',
      'connect as postgres@postgres',
      url,
      'postgres://other:password@other-host:5433/other-db',
      'postgres_backup:5432 other-postgres:5432 postgres:54321 @postgres.internal',
    ];
    expect(redactMigrationOutput(lines.join('\n'), url)).toBe(
      [
        'Datasource "db": PostgreSQL database "phzm", schema "public" at "[oculto]"',
        'user postgres',
        'Error: cannot reach [oculto].',
        'connect as postgres@[oculto]',
        'postgresql://[oculto]',
        'postgresql://[oculto]',
        'postgres_backup:5432 other-postgres:5432 postgres:54321 @postgres.internal',
      ].join('\n'),
    );
  });
});
