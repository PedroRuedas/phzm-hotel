import { randomUUID } from 'node:crypto';

import type pg from 'pg';

export interface TenantOverrides {
  id?: string;
  slug?: string;
  name?: string;
}

/**
 * Cria `organization` + `tenant` (mesmo id) pela conexão owner. O owner é dono
 * das tabelas e é superuser no banco de teste, então ignora RLS.
 */
export async function createTenantAsOwner(
  owner: pg.Client,
  overrides: TenantOverrides = {},
): Promise<{ id: string; slug: string }> {
  const id = overrides.id ?? randomUUID();
  const slug = overrides.slug ?? `hotel-${id.slice(0, 8)}`;
  const name = overrides.name ?? `Hotel ${slug}`;
  await owner.query(
    `insert into organization (id, name, slug, created_at) values ($1, $2, $3, now())`,
    [id, name, slug],
  );
  await owner.query(
    `insert into tenant (id, slug, name, trial_ends_at) values ($1, $2, $3, now() + interval '30 days')`,
    [id, slug, name],
  );
  return { id, slug };
}

/**
 * Remove a organization e o tenant. audit_log -> tenant é RESTRICT (append-only),
 * então o owner apaga o log de auditoria antes, de propósito.
 */
export async function deleteTenantAsOwner(owner: pg.Client, id: string): Promise<void> {
  // Todas as FKs de tenant são RESTRICT: apaga dos filhos para os pais.
  // Fase 5B: mensagens, FNRH, documentos (antes do pré-check-in), dados sensíveis e hóspedes da
  // reserva, todos antes de guest/reservation; a conexão FNRH só depende do hotel.
  await owner.query('delete from message_log where tenant_id = $1', [id]);
  await owner.query('delete from fnrh_submission where tenant_id = $1', [id]);
  await owner.query('delete from guest_document where tenant_id = $1', [id]);
  await owner.query('delete from guest_sensitive where tenant_id = $1', [id]);
  await owner.query('delete from reservation_guest where tenant_id = $1', [id]);
  await owner.query('delete from fnrh_connection where tenant_id = $1', [id]);
  await owner.query('delete from folio_item where tenant_id = $1', [id]);
  await owner.query('delete from pre_checkin where tenant_id = $1', [id]);
  await owner.query('delete from housekeeping_event where tenant_id = $1', [id]);
  await owner.query('delete from room_occupancy where tenant_id = $1', [id]);
  await owner.query('update payment set refund_of_payment_id = null where tenant_id = $1', [id]);
  await owner.query('delete from payment where tenant_id = $1', [id]);
  await owner.query('delete from webhook_event where tenant_id = $1', [id]);
  await owner.query('delete from oauth_state where tenant_id = $1', [id]);
  await owner.query('delete from mp_connection where tenant_id = $1', [id]);
  await owner.query('delete from stay where tenant_id = $1', [id]);
  await owner.query('delete from block where tenant_id = $1', [id]);
  await owner.query('delete from refund_request where tenant_id = $1', [id]);
  await owner.query('delete from reservation where tenant_id = $1', [id]);
  await owner.query('delete from guest where tenant_id = $1', [id]);
  await owner.query('delete from price_rule where tenant_id = $1', [id]);
  await owner.query('delete from rate_plan where tenant_id = $1', [id]);
  await owner.query('delete from holiday where tenant_id = $1', [id]);
  await owner.query('delete from tenant_settings where tenant_id = $1', [id]);
  await owner.query('delete from room where tenant_id = $1', [id]);
  await owner.query('delete from room_type where tenant_id = $1', [id]);
  await owner.query('delete from audit_log where tenant_id = $1', [id]);
  // Fase 6A: assinatura do hotel (backfill e cadastro criam a linha).
  await owner.query('delete from subscription_payment where tenant_id = $1', [id]);
  await owner.query('delete from subscription where tenant_id = $1', [id]);
  await owner.query('delete from organization where id = $1', [id]);
}

/** Igual a deleteTenantAsOwner, localizando a organization pelo slug. */
export async function deleteTenantBySlugAsOwner(owner: pg.Client, slug: string): Promise<void> {
  const { rows } = await owner.query<{ id: string }>(
    'select id from organization where slug = $1',
    [slug],
  );
  for (const r of rows) await deleteTenantAsOwner(owner, r.id);
}

export interface RoomTypeOverrides {
  name?: string;
  basePrice?: number;
  baseOccupancy?: number;
  maxOccupancy?: number;
}

/** Cria um tipo de quarto pela conexão owner (ignora RLS). */
export async function createRoomTypeAsOwner(
  owner: pg.Client,
  tenantId: string,
  overrides: RoomTypeOverrides = {},
): Promise<{ id: string; name: string }> {
  const id = randomUUID();
  const name = overrides.name ?? `Tipo ${id.slice(0, 8)}`;
  await owner.query(
    `insert into room_type (id, tenant_id, name, base_occupancy, max_occupancy, base_price)
     values ($1, $2, $3, $4, $5, $6)`,
    [
      id,
      tenantId,
      name,
      overrides.baseOccupancy ?? 2,
      overrides.maxOccupancy ?? 3,
      overrides.basePrice ?? 20000,
    ],
  );
  return { id, name };
}

export interface RoomOverrides {
  name?: string;
  floor?: string | null;
  active?: boolean;
  sortOrder?: number;
}

/** Cria um quarto pela conexão owner (ignora RLS). */
export async function createRoomAsOwner(
  owner: pg.Client,
  tenantId: string,
  roomTypeId: string,
  overrides: RoomOverrides = {},
): Promise<{ id: string; name: string }> {
  const id = randomUUID();
  const name = overrides.name ?? `Quarto ${id.slice(0, 8)}`;
  await owner.query(
    `insert into room (id, tenant_id, room_type_id, name, floor, active, sort_order)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [
      id,
      tenantId,
      roomTypeId,
      name,
      overrides.floor ?? null,
      overrides.active ?? true,
      overrides.sortOrder ?? 0,
    ],
  );
  return { id, name };
}
