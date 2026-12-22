import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ZodError } from 'zod';

import { MissingTenantContextError, recordAudit } from '@/modules/audit/audit';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { createPrismaClient, db } from '@/server/db/client';
import { withTenant } from '@/server/db/tenant';

import { appUrl, ownerUrl } from '../setup/db';
import {
  createTenantAsOwner,
  deleteTenantAsOwner,
  deleteTenantBySlugAsOwner,
} from '../setup/factories';

describe('audit log append-only', () => {
  let owner: pg.Client;
  let appClient: ReturnType<typeof createPrismaClient>;
  let tenant: { id: string; slug: string };

  beforeAll(async () => {
    owner = new pg.Client(ownerUrl());
    await owner.connect();
    tenant = await createTenantAsOwner(owner);
    appClient = createPrismaClient(appUrl());
  });

  afterAll(async () => {
    await appClient.$disconnect();
    await db.$disconnect();
    await deleteTenantAsOwner(owner, tenant.id);
    // registerHotel cria organization (tenant e audit_log caem em cascata), member e user.
    await deleteTenantBySlugAsOwner(owner, 'pousada-audit');
    await owner.query(`delete from "user" where email = 'audit-hotel@example.com'`);
    await owner.end();
  });

  const count = async (action: string) =>
    Number(
      (
        await owner.query<{ n: string }>(
          'select count(*) n from audit_log where tenant_id = $1 and action = $2',
          [tenant.id, action],
        )
      ).rows[0]!.n,
    );

  it('records entry in same transaction', async () => {
    await expect(
      withTenant(
        tenant.id,
        async (tx) => {
          await recordAudit(tx, {
            actorUserId: null,
            action: 'guest.viewed',
            entity: 'guest',
            entityId: 'g-1',
            metadata: { reason: 'rollback' },
          });
          throw new Error('boom');
        },
        appClient,
      ),
    ).rejects.toThrow('boom');
    expect(await count('guest.viewed')).toBe(0);

    await withTenant(
      tenant.id,
      (tx) =>
        recordAudit(tx, {
          actorUserId: null,
          action: 'guest.viewed',
          entity: 'guest',
          ip: '203.0.113.7',
        }),
      appClient,
    );
    expect(await count('guest.viewed')).toBe(1);
    const row = (
      await owner.query<{ tenant_id: string; ip: string; metadata: unknown }>(
        `select tenant_id, ip, metadata from audit_log where tenant_id = $1 and action = 'guest.viewed'`,
        [tenant.id],
      )
    ).rows[0]!;
    expect(row.tenant_id).toBe(tenant.id);
    expect(row.ip).toBe('203.0.113.7');
    expect(row.metadata).toEqual({});
  });

  it('app role cannot update audit_log', async () => {
    await expect(
      withTenant(
        tenant.id,
        (tx) =>
          tx.$executeRaw`update audit_log set action = 'hacked' where tenant_id = ${tenant.id}::uuid`,
        appClient,
      ),
    ).rejects.toThrow(/permission denied/i);
  });

  it('app role cannot delete audit_log', async () => {
    await expect(
      withTenant(
        tenant.id,
        (tx) => tx.$executeRaw`delete from audit_log where tenant_id = ${tenant.id}::uuid`,
        appClient,
      ),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      withTenant(tenant.id, (tx) => tx.$executeRaw`truncate audit_log`, appClient),
    ).rejects.toThrow(/permission denied/i);
  });

  it('rejects without tenant context', async () => {
    await expect(
      appClient.$transaction((tx) =>
        recordAudit(tx, { actorUserId: null, action: 'guest.viewed', entity: 'guest' }),
      ),
    ).rejects.toBeInstanceOf(MissingTenantContextError);
  });

  it('rejects invalid entries', async () => {
    const bad = [
      { action: 'Guest Viewed', entity: 'guest' },
      { action: 'a'.repeat(65), entity: 'guest' },
      { action: 'guest.viewed', entity: 'e'.repeat(65) },
      { action: 'guest.viewed', entity: 'guest', metadata: { big: 'x'.repeat(9000) } },
    ];
    for (const entry of bad) {
      await expect(
        withTenant(tenant.id, (tx) => recordAudit(tx, { actorUserId: null, ...entry }), appClient),
      ).rejects.toBeInstanceOf(ZodError);
    }
  });

  it('registerHotel writes tenant.created', async () => {
    const result = await registerHotel({
      acceptTerms: true,
      ownerName: 'Maria Souza',
      email: 'audit-hotel@example.com',
      password: 'senha-super-segura',
      hotelName: 'Pousada Audit',
      slug: 'pousada-audit',
    });
    const rows = (
      await owner.query<{
        actor_user_id: string;
        entity: string;
        entity_id: string;
        metadata: unknown;
      }>(
        `select actor_user_id, entity, entity_id, metadata from audit_log
          where tenant_id = $1 and action = 'tenant.created'`,
        [result.tenantId],
      )
    ).rows;
    expect(rows).toEqual([
      {
        actor_user_id: result.userId,
        entity: 'tenant',
        entity_id: result.tenantId,
        metadata: { slug: 'pousada-audit' },
      },
    ]);
  });

  it('deleting an organization with audit rows is refused (RESTRICT, not CASCADE) — I1', async () => {
    const t = await createTenantAsOwner(owner);
    await withTenant(
      t.id,
      (tx) => recordAudit(tx, { actorUserId: null, action: 'probe.kept', entity: 'tenant' }),
      appClient,
    );
    // Tabelas novas (Fases 6A e 6B) saem antes: a recusa tem de vir do audit_log, não delas.
    await owner.query('delete from billing_notification where tenant_id = $1', [t.id]);
    await owner.query('delete from terms_acceptance where tenant_id = $1', [t.id]);
    await owner.query('delete from subscription_payment where tenant_id = $1', [t.id]);
    await owner.query('delete from subscription where tenant_id = $1', [t.id]);
    await owner.query('delete from card_preapproval where tenant_id = $1', [t.id]);
    await expect(
      appClient.$executeRaw`delete from organization where id = ${t.id}::uuid`,
    ).rejects.toThrow(/foreign key|violates|restrict/i);
    // Observador independente: conexão owner, SQL cru.
    const left = await owner.query<{ n: string }>(
      'select count(*) n from audit_log where tenant_id = $1',
      [t.id],
    );
    expect(Number(left.rows[0]!.n)).toBe(1);
    await deleteTenantAsOwner(owner, t.id);
  });
});
