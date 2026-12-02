import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ownerUrl } from '../setup/db';
import { findRlsViolations } from '../setup/rls';

describe('estrutura de RLS das tabelas de tenant', () => {
  let owner: pg.Client;

  beforeAll(async () => {
    owner = new pg.Client(ownerUrl());
    await owner.connect();
  });

  afterAll(async () => {
    await owner.query('drop schema if exists rls_probe cascade');
    await owner.end();
  });

  it('every tenant table has forced RLS, tenant_isolation policy and RESTRICT fk', async () => {
    expect(await findRlsViolations(owner)).toEqual([]);
  });

  it('checker flags a non-compliant table', async () => {
    await owner.query('drop schema if exists rls_probe cascade');
    await owner.query('create schema rls_probe');
    await owner.query(
      'create table rls_probe.bad (tenant_id uuid references public.tenant(id) on delete cascade)',
    );
    expect(await findRlsViolations(owner, 'rls_probe')).toContain('bad');
  });
});
