import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ZodError } from 'zod';

import { listAuditLogs } from '@/modules/audit/list';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { ForbiddenError } from '@/server/auth/errors';
import { db } from '@/server/db/client';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { deleteTenantAsOwner } from '../setup/factories';

const PASSWORD = 'senha-super-segura';
type Hotel = Awaited<ReturnType<typeof createHotel>>;

let owner: pg.Client;
let hotel: Hotel;
let other: Hotel;
let manager: Headers;
let reception: Headers;
let housekeeping: Headers;
let roomIds: string[];
const tenants: string[] = [];
const users: string[] = [];

async function createHotel(name: string) {
  const slug = `audit-${randomUUID().slice(0, 8)}`;
  const email = `${slug}@example.com`;
  const { tenantId, userId } = await registerHotel({
    acceptTerms: true,
    ownerName: name,
    email,
    password: PASSWORD,
    hotelName: 'Pousada Auditoria',
    slug,
  });
  tenants.push(tenantId);
  users.push(userId);
  return { tenantId, userId, slug, email, headers: await signInHeaders(email, PASSWORD) };
}

async function staff(role: 'manager' | 'front_desk' | 'housekeeping') {
  const email = `${hotel.slug}-${role}@example.com`;
  const { user } = await getAuth().api.signUpEmail({
    body: { name: role, email, password: PASSWORD },
  });
  users.push(user.id);
  await owner.query(
    `insert into member (id, organization_id, user_id, role, created_at)
     values (gen_random_uuid(), $1, $2, $3, now())`,
    [hotel.tenantId, user.id, role],
  );
  return signInHeaders(email, PASSWORD);
}

async function auditRow(tenant: Hotel, action: string, entity: string, actorUserId: string | null) {
  const { rows } = await owner.query<{ id: string }>(
    `insert into audit_log (id, tenant_id, action, entity, actor_user_id, metadata, ip, created_at)
     values (gen_random_uuid(), $1, $2, $3, $4, '{"token":"segredo-audit"}', '203.0.113.1', '2026-12-20T12:00:00Z')
     returning id`,
    [tenant.tenantId, action, entity, actorUserId],
  );
  return rows[0]!.id;
}

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
  hotel = await createHotel('Maria Souza');
  other = await createHotel('Outro dono');
  manager = await staff('manager');
  reception = await staff('front_desk');
  housekeeping = await staff('housekeeping');

  roomIds = [];
  for (let i = 0; i < 51; i++) {
    roomIds.push(await auditRow(hotel, 'room.updated', 'room', hotel.userId));
  }
  roomIds.push(await auditRow(hotel, 'room_type.created', 'room_type', null));
  await auditRow(hotel, 'roomxtype.created', 'probe', null);
  await auditRow(hotel, 'payment.approved', 'payment', 'usuario-removido');
  await auditRow(other, 'room.updated', 'room', other.userId);
});

afterAll(async () => {
  for (const tenantId of tenants) await deleteTenantAsOwner(owner, tenantId);
  await owner.query('delete from "user" where id = any($1::text[])', [users]);
  await owner.end();
  await db.$disconnect();
});

describe('consulta da auditoria', () => {
  it('dono e gerente veem apenas o próprio hotel, com o nome do ator e sem dados sensíveis', async () => {
    for (const headers of [hotel.headers, manager]) {
      const view = await listAuditLogs(headers, hotel.slug, { action: 'room.updated' });
      expect(view.total).toBe(51);
      expect(view.items.every((item) => roomIds.includes(item.id))).toBe(true);
      expect(view.items.every((item) => item.actorName === 'Maria Souza')).toBe(true);
      const serialized = JSON.stringify(view);
      expect(serialized).not.toContain(hotel.email);
      expect(serialized).not.toContain('segredo-audit');
      expect(serialized).not.toContain('203.0.113.1');
      await expect(listAuditLogs(headers, other.slug)).rejects.toBeInstanceOf(ForbiddenError);
    }
    const view = await listAuditLogs(other.headers, other.slug, { action: 'room' });
    expect(view.total).toBe(1);
    expect(view.items[0]?.actorName).toBe('Outro dono');
  });

  it('recepção e limpeza recebem ForbiddenError', async () => {
    for (const headers of [reception, housekeeping]) {
      await expect(listAuditLogs(headers, hotel.slug)).rejects.toBeInstanceOf(ForbiddenError);
    }
  });

  it('filtra por prefixo, ação exata e entidade, resolvendo sistema e usuários removidos', async () => {
    const category = await listAuditLogs(hotel.headers, hotel.slug, { action: 'room' });
    expect(category.total).toBe(53);
    const type = await listAuditLogs(hotel.headers, hotel.slug, { action: 'room_type' });
    expect(type.total).toBe(1);
    expect(type.items[0]?.actorName).toBe('Sistema');
    const entity = await listAuditLogs(hotel.headers, hotel.slug, {
      action: 'room',
      entity: 'room',
    });
    expect(entity.total).toBe(51);
    const payment = await listAuditLogs(hotel.headers, hotel.slug, { action: 'payment.approved' });
    expect(payment.items[0]?.actorName).toBe('Usuário removido');
    expect(await listAuditLogs(hotel.headers, hotel.slug, { action: 'guest' })).toMatchObject({
      total: 0,
      items: [],
      hasPrev: false,
      hasNext: false,
    });
  });

  it('pagina de 50 em 50 e desempata por id descendente', async () => {
    const first = await listAuditLogs(hotel.headers, hotel.slug, { action: 'room.updated' });
    const second = await listAuditLogs(hotel.headers, hotel.slug, {
      action: 'room.updated',
      page: '2',
    });
    expect(first).toMatchObject({ page: 1, total: 51, hasPrev: false, hasNext: true });
    expect(second).toMatchObject({ page: 2, total: 51, hasPrev: true, hasNext: false });
    expect(first.items).toHaveLength(50);
    expect(second.items).toHaveLength(1);
    expect([...first.items, ...second.items].map((item) => item.id)).toEqual(
      roomIds.slice(0, 51).sort().reverse(),
    );
  });

  it('valida os filtros', async () => {
    for (const filters of [
      { page: 0 },
      { page: 1.5 },
      { action: '%' },
      { entity: 'x'.repeat(65) },
    ]) {
      await expect(listAuditLogs(hotel.headers, hotel.slug, filters)).rejects.toBeInstanceOf(
        ZodError,
      );
    }
  });

  it('continua disponível para dono e gerente com o hotel suspenso', async () => {
    await owner.query("update tenant set status = 'SUSPENDED' where id = $1", [hotel.tenantId]);
    try {
      for (const headers of [hotel.headers, manager]) {
        expect(await listAuditLogs(headers, hotel.slug, { action: 'room.updated' })).toMatchObject({
          total: 51,
        });
      }
      for (const headers of [reception, housekeeping]) {
        await expect(listAuditLogs(headers, hotel.slug)).rejects.toBeInstanceOf(ForbiddenError);
      }
    } finally {
      await owner.query("update tenant set status = 'TRIAL' where id = $1", [hotel.tenantId]);
    }
  });
});
