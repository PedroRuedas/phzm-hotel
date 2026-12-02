import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ownerUrl } from '../setup/db';
import { findRlsViolations } from '../setup/rls';

const POLICY = `using (tenant_id::text = current_setting('app.tenant_id', true))`;

type ProbeOptions = {
  onDelete: 'cascade' | 'restrict';
  rls: boolean;
  force: boolean;
  policy: boolean;
};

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

  describe('checker flags each rule on its own', () => {
    let flagged: string[];

    async function makeProbe(name: string, o: ProbeOptions) {
      await owner.query(
        `create table rls_probe.${name} (tenant_id uuid references public.tenant(id) on delete ${o.onDelete})`,
      );
      if (o.rls) await owner.query(`alter table rls_probe.${name} enable row level security`);
      if (o.force) await owner.query(`alter table rls_probe.${name} force row level security`);
      if (o.policy) {
        await owner.query(`create policy tenant_isolation on rls_probe.${name} ${POLICY}`);
      }
    }

    beforeAll(async () => {
      await owner.query('drop schema if exists rls_probe cascade');
      await owner.query('create schema rls_probe');
      await makeProbe('only_cascade', {
        onDelete: 'cascade',
        rls: true,
        force: true,
        policy: true,
      });
      await makeProbe('only_not_forced', {
        onDelete: 'restrict',
        rls: true,
        force: false,
        policy: true,
      });
      await makeProbe('only_no_policy', {
        onDelete: 'restrict',
        rls: true,
        force: true,
        policy: false,
      });
      await makeProbe('only_rls_off', {
        onDelete: 'restrict',
        rls: false,
        force: true,
        policy: true,
      });
      await makeProbe('compliant', { onDelete: 'restrict', rls: true, force: true, policy: true });
      flagged = await findRlsViolations(owner, 'rls_probe');
    });

    it.each(['only_cascade', 'only_not_forced', 'only_no_policy', 'only_rls_off'])(
      'flags %s',
      (name) => {
        expect(flagged).toContain(name);
      },
    );

    it('does not flag the compliant table', () => {
      expect(flagged).not.toContain('compliant');
    });
  });
});
