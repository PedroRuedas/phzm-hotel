import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createPrismaClient } from '@/server/db/client';
import { withTenant } from '@/server/db/tenant';

import { appUrl, ownerUrl } from '../setup/db';
import { createTenantAsOwner, deleteTenantAsOwner } from '../setup/factories';

type TenantRef = { id: string; slug: string };

describe('isolamento de tenant (RLS forçado)', () => {
  let owner: pg.Client;
  let appClient: ReturnType<typeof createPrismaClient>;
  let A: TenantRef;
  let B: TenantRef;

  beforeAll(async () => {
    owner = new pg.Client(ownerUrl());
    await owner.connect();
    A = await createTenantAsOwner(owner);
    B = await createTenantAsOwner(owner);
    for (const t of [A, B]) {
      await owner.query(
        `insert into audit_log (id, tenant_id, action, entity) values (gen_random_uuid(), $1, 'seed', 'test')`,
        [t.id],
      );
    }
    appClient = createPrismaClient(appUrl());
  });

  afterAll(async () => {
    await appClient.$disconnect();
    await deleteTenantAsOwner(owner, A.id);
    await deleteTenantAsOwner(owner, B.id);
    await owner.end();
  });

  it('reads only own rows', async () => {
    const rows = await withTenant(A.id, (tx) => tx.auditLog.findMany(), appClient);
    expect(rows).toHaveLength(1);
    expect(rows.every((r) => r.tenantId === A.id)).toBe(true);
  });

  it('forgotten where still isolated', async () => {
    const count = await withTenant(A.id, (tx) => tx.auditLog.count(), appClient);
    expect(count).toBe(1);
  });

  it('cannot update other tenant rows', async () => {
    // `tenant` ainda aceita UPDATE para o app: só o USING do RLS esconde a linha de B.
    const res = await withTenant(
      A.id,
      (tx) => tx.tenant.updateMany({ where: { id: B.id }, data: { name: 'hacked' } }),
      appClient,
    );
    expect(res.count).toBe(0);
    const { rows } = await owner.query<{ name: string }>('select name from tenant where id = $1', [
      B.id,
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.name).not.toBe('hacked');
  });

  it('cannot delete other tenant rows', async () => {
    const res = await withTenant(
      A.id,
      (tx) => tx.tenant.deleteMany({ where: { id: B.id } }),
      appClient,
    );
    expect(res.count).toBe(0);
    const { rows } = await owner.query('select 1 from tenant where id = $1', [B.id]);
    expect(rows).toHaveLength(1);
  });

  it('audit_log update is denied even cross-tenant', async () => {
    await expect(
      withTenant(
        A.id,
        (tx) => tx.auditLog.updateMany({ where: { tenantId: B.id }, data: { action: 'hacked' } }),
        appClient,
      ),
    ).rejects.toThrow(/permission denied/i);
    const { rows } = await owner.query('select action from audit_log where tenant_id = $1', [B.id]);
    expect(rows).toEqual([{ action: 'seed' }]);
  });

  it('audit_log delete is denied even cross-tenant', async () => {
    await expect(
      withTenant(A.id, (tx) => tx.auditLog.deleteMany({ where: { tenantId: B.id } }), appClient),
    ).rejects.toThrow(/permission denied/i);
    const { rows } = await owner.query('select 1 from audit_log where tenant_id = $1', [B.id]);
    expect(rows).toHaveLength(1);
  });

  it('cannot insert into another tenant', async () => {
    await expect(
      withTenant(
        A.id,
        (tx) => tx.auditLog.create({ data: { tenantId: B.id, action: 'x', entity: 'y' } }),
        appClient,
      ),
    ).rejects.toThrow(/row-level security|row level security/i);
  });

  it('no context returns nothing', async () => {
    expect(await appClient.auditLog.count()).toBe(0);
    expect(await appClient.tenant.count()).toBe(0);
  });

  it('context does not leak across transactions', async () => {
    const single = createPrismaClient(appUrl(), { max: 1 });
    try {
      const a = await withTenant(A.id, (tx) => tx.auditLog.count(), single);
      const b = await withTenant(B.id, (tx) => tx.auditLog.findMany(), single);
      expect(a).toBe(1);
      expect(b.every((r) => r.tenantId === B.id)).toBe(true);
      expect(await single.auditLog.count()).toBe(0);
      const ctx = await single.$queryRaw<
        { v: string | null }[]
      >`select current_setting('app.tenant_id', true) as v`;
      expect(ctx[0]?.v === null || ctx[0]?.v === '').toBe(true);
    } finally {
      await single.$disconnect();
    }
  });

  it('tenant_id_by_slug resolves without context', async () => {
    const found = await appClient.$queryRaw<
      { id: string | null }[]
    >`select public.tenant_id_by_slug(${A.slug}::text) as id`;
    expect(found[0]?.id).toBe(A.id);
    const none = await appClient.$queryRaw<
      { id: string | null }[]
    >`select public.tenant_id_by_slug(${'nao-existe'}::text) as id`;
    expect(none[0]?.id).toBeNull();
  });

  it('tenant_lookup_by_slug resolves id and status without granting table access', async () => {
    await owner.query("update tenant set status = 'SUSPENDED' where id = $1", [A.id]);
    try {
      const found =
        await appClient.$queryRaw`select * from public.tenant_lookup_by_slug(${A.slug})`;
      expect(found).toEqual([{ id: A.id, status: 'SUSPENDED' }]);
      const none =
        await appClient.$queryRaw`select * from public.tenant_lookup_by_slug(${'nao-existe'})`;
      expect(none).toEqual([]);
      expect(await appClient.tenant.count()).toBe(0);
      const { rows } = await owner.query(
        `select 1 from pg_proc p cross join lateral aclexplode(p.proacl) a
          where p.oid = 'public.tenant_lookup_by_slug(text)'::regprocedure
            and a.grantee = 0 and a.privilege_type = 'EXECUTE'`,
      );
      expect(rows).toEqual([]);
    } finally {
      await owner.query("update tenant set status = 'TRIAL' where id = $1", [A.id]);
    }
  });

  it('force RLS is on', async () => {
    const { rows } = await owner.query<{ relforcerowsecurity: boolean }>(
      `select relforcerowsecurity from pg_class where relname in ('tenant','audit_log') and relkind = 'r'`,
    );
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.relforcerowsecurity)).toBe(true);
  });

  it('phzm_app has default DML privileges on new tables created by the migration owner', async () => {
    const { rows } = await owner.query<{ privs: string }>(
      `select string_agg(x.privilege_type, ',' order by x.privilege_type) as privs
         from pg_default_acl d
         join pg_namespace n on n.oid = d.defaclnamespace
         join pg_roles o on o.oid = d.defaclrole and o.rolname = current_user
         cross join lateral aclexplode(d.defaclacl) x
         join pg_roles g on g.oid = x.grantee and g.rolname = 'phzm_app'
        where n.nspname = 'public' and d.defaclobjtype = 'r'`,
    );
    expect(rows[0]?.privs).toBe('DELETE,INSERT,SELECT,UPDATE');
  });
});
