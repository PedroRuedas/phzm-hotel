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
});
