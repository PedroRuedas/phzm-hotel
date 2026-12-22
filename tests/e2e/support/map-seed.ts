import { randomUUID } from 'node:crypto';

import { hashPassword } from 'better-auth/crypto';
import type pg from 'pg';

import {
  createRoomAsOwner,
  createRoomTypeAsOwner,
  createTenantAsOwner,
} from '../../setup/factories';

/** Hoje em America/Sao_Paulo (o fuso padrão do hotel), como 'YYYY-MM-DD'. */
export function todayInSaoPaulo(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

/** Soma dias a uma data 'YYYY-MM-DD' em aritmética UTC (sem fuso do processo). */
export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** "dd/mm", como o mapa mostra as datas. */
export function shortDate(date: string): string {
  return `${date.slice(8, 10)}/${date.slice(5, 7)}`;
}

/**
 * Hotel + dono direto no banco (sem a tela de cadastro, que tem limite de 5 por IP por hora
 * e é coberta pelo signup.spec). A senha usa o mesmo hash do Better Auth, para o login real.
 */
export async function seedOwner(
  db: pg.Client,
  args: { slug: string; hotelName: string; name: string; email: string; password: string },
): Promise<{ tenantId: string }> {
  const { id: tenantId } = await createTenantAsOwner(db, { slug: args.slug, name: args.hotelName });
  const userId = randomUUID();
  await db.query(
    `insert into "user" (id, name, email, email_verified, updated_at) values ($1, $2, $3, true, now())`,
    [userId, args.name, args.email],
  );
  await db.query(
    `insert into account (id, account_id, provider_id, user_id, password, updated_at)
     values ($1, $2, 'credential', $2, $3, now())`,
    [randomUUID(), userId, await hashPassword(args.password)],
  );
  await db.query(
    `insert into member (id, organization_id, user_id, role, created_at)
     values ($1, $2, $3, 'owner', now())`,
    [randomUUID(), tenantId, userId],
  );
  return { tenantId };
}

export interface MapSeed {
  rooms: { r101: string; r102: string };
  plans: { standard: string; superior: string };
}

/** Apaga reservas, bloqueios e inventário do hotel (dos filhos para os pais; FKs RESTRICT). */
export async function resetHotel(db: pg.Client, tenantId: string): Promise<void> {
  for (const table of [
    // Fase 5B: mensagens, FNRH, documentos (antes do pré-check-in), dados sensíveis, hóspedes da
    // reserva e a conexão FNRH, todos antes de guest/reservation.
    'message_log',
    'fnrh_submission',
    'guest_document',
    'guest_sensitive',
    'reservation_guest',
    'fnrh_connection',
    // Fase 5A: consumos, pré-check-in e o histórico da governança (o check-out suja o quarto).
    'folio_item',
    'pre_checkin',
    'housekeeping_event',
    'sync_conflict',
    'room_occupancy',
    'payment',
    'stay',
    'block',
    'refund_request',
    'reservation',
    'guest',
    'price_rule',
    'rate_plan',
    'ical_feed',
    'ical_export_token',
    'room',
    'room_type',
    // Fase 6A: cobranças e assinatura do hotel (a assinatura depois das cobranças).
    'subscription_payment',
    'subscription',
  ]) {
    await db.query(`delete from ${table} where tenant_id = $1`, [tenantId]);
  }
}

async function ratePlan(db: pg.Client, tenantId: string, roomTypeId: string): Promise<string> {
  const id = randomUUID();
  await db.query(
    `insert into rate_plan (id, tenant_id, room_type_id, name, cancellation_policy)
     values ($1, $2, $3, 'Tarifa padrão', $4)`,
    [id, tenantId, roomTypeId, { kind: 'FLEXIBLE', freeUntilDays: 1, refundPctAfter: 0 }],
  );
  return id;
}

/**
 * Dois tipos, um quarto em cada: 101 (Standard, R$ 250) e 102 (Superior, R$ 300). Mover de
 * 101 para 102 muda o preço, então o diálogo tem diferença a mostrar.
 */
export async function seedRooms(db: pg.Client, tenantId: string): Promise<MapSeed> {
  await resetHotel(db, tenantId);
  const standard = await createRoomTypeAsOwner(db, tenantId, {
    name: 'Standard',
    basePrice: 25000,
  });
  const superior = await createRoomTypeAsOwner(db, tenantId, {
    name: 'Superior',
    basePrice: 30000,
  });
  return {
    plans: {
      standard: await ratePlan(db, tenantId, standard.id),
      superior: await ratePlan(db, tenantId, superior.id),
    },
    rooms: {
      r101: (await createRoomAsOwner(db, tenantId, standard.id, { name: '101' })).id,
      r102: (await createRoomAsOwner(db, tenantId, superior.id, { name: '102' })).id,
    },
  };
}

/** Reserva de balcão confirmada, uma estadia, com a ocupação ativa (como o serviço grava). */
export async function seedReservation(
  db: pg.Client,
  tenantId: string,
  args: {
    guest: string;
    code: string;
    roomId: string;
    ratePlanId: string;
    checkIn: string;
    checkOut: string;
    nightly: number;
  },
): Promise<{ reservationId: string; stayId: string }> {
  const guestId = randomUUID();
  const reservationId = randomUUID();
  const stayId = randomUUID();
  const nights: Array<{ date: string; price: number }> = [];
  for (let d = args.checkIn; d < args.checkOut; d = addDays(d, 1)) {
    nights.push({ date: d, price: args.nightly });
  }
  const total = nights.length * args.nightly;
  await db.query(`insert into guest (id, tenant_id, name) values ($1, $2, $3)`, [
    guestId,
    tenantId,
    args.guest,
  ]);
  await db.query(
    `insert into reservation (id, tenant_id, code, guest_id, channel, status, total, policy_snapshot)
     values ($1, $2, $3, $4, 'DESK', 'CONFIRMED', $5, $6)`,
    [
      reservationId,
      tenantId,
      args.code,
      guestId,
      total,
      { kind: 'FLEXIBLE', freeUntilDays: 1, refundPctAfter: 0 },
    ],
  );
  await db.query(
    `insert into stay (id, tenant_id, reservation_id, room_id, rate_plan_id, check_in, check_out,
                       adults, children, price_breakdown, total)
     values ($1, $2, $3, $4, $5, $6, $7, 2, 0, $8, $9)`,
    [
      stayId,
      tenantId,
      reservationId,
      args.roomId,
      args.ratePlanId,
      args.checkIn,
      args.checkOut,
      JSON.stringify(nights),
      total,
    ],
  );
  await db.query(
    `insert into room_occupancy (id, tenant_id, room_id, start_date, end_date, kind, stay_id)
     values (gen_random_uuid(), $1, $2, $3, $4, 'STAY', $5)`,
    [tenantId, args.roomId, args.checkIn, args.checkOut, stayId],
  );
  return { reservationId, stayId };
}

/** Bloqueio de manutenção com a ocupação ativa. */
export async function seedBlock(
  db: pg.Client,
  tenantId: string,
  args: { roomId: string; startDate: string; endDate: string; kind?: 'MAINTENANCE' | 'EXTERNAL' },
): Promise<string> {
  const id = randomUUID();
  await db.query(
    `insert into block (id, tenant_id, room_id, kind, start_date, end_date, reason)
     values ($1, $2, $3, $4, $5, $6, null)`,
    [id, tenantId, args.roomId, args.kind ?? 'MAINTENANCE', args.startDate, args.endDate],
  );
  await db.query(
    `insert into room_occupancy (id, tenant_id, room_id, start_date, end_date, kind, block_id)
     values (gen_random_uuid(), $1, $2, $3, $4, 'BLOCK', $5)`,
    [tenantId, args.roomId, args.startDate, args.endDate, id],
  );
  return id;
}
