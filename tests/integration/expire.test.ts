import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createRoomType } from '@/modules/inventory/inventory';
import { confirmDeposit } from '@/modules/reservations/deposit';
import { createDeskReservation } from '@/modules/reservations/desk';
import { expireDueReservations } from '@/modules/reservations/expire';
import { findAvailableRooms, occupy } from '@/modules/reservations/occupancy';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { db } from '@/server/db/client';
import { closeOwner } from '@/server/db/owner';
import { withTenant } from '@/server/db/tenant';
import { runExpireReservations } from '@/worker/jobs/expire-reservations';
import type { LocalDate } from '@/lib/dates';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner } from '../setup/factories';

const PASSWORD = 'senha-super-segura';
let owner: pg.Client;

interface Hotel {
  tenantId: string;
  slug: string;
  headers: Headers;
  roomTypeId: string;
  ratePlanId: string;
}

// Relógio em 2020: as reservas dos outros arquivos de teste (banco compartilhado) têm prazo
// bem depois disso, então o job desta suíte não as toca.
const CREATED_AT = new Date('2020-06-01T12:00:00.000Z');
const AFTER_HOLD = new Date('2020-06-10T12:00:00.000Z');
const WITHIN_HOLD = new Date('2020-06-01T12:10:00.000Z');
const CHECK_IN = '2034-02-10' as LocalDate;
const CHECK_OUT = '2034-02-12' as LocalDate;

async function hotel(tag: string): Promise<Hotel> {
  const suffix = `exp-${tag}-${randomUUID().slice(0, 6)}`;
  const email = `${suffix}@example.com`;
  const slug = `hotel-${suffix}`;
  const reg = await registerHotel({
    acceptTerms: true,
    ownerName: 'Maria Souza',
    email,
    password: PASSWORD,
    hotelName: `Hotel ${suffix}`,
    slug,
  });
  const headers = await signInHeaders(email, PASSWORD);
  const type = await createRoomType(headers, slug, {
    name: 'Standard',
    baseOccupancy: 2,
    maxOccupancy: 3,
    basePrice: 25000,
  });
  const { rows } = await owner.query<{ id: string }>(
    'select id from rate_plan where room_type_id = $1',
    [type.id],
  );
  return { tenantId: reg.tenantId, slug, headers, roomTypeId: type.id, ratePlanId: rows[0]!.id };
}

async function newRoom(h: Hotel): Promise<string> {
  return (await createRoomAsOwner(owner, h.tenantId, h.roomTypeId)).id;
}

async function pending(h: Hotel, roomId: string) {
  return createDeskReservation(
    h.headers,
    h.slug,
    {
      guest: { name: 'João da Silva' },
      stays: [
        { roomId, ratePlanId: h.ratePlanId, checkIn: CHECK_IN, checkOut: CHECK_OUT, adults: 2 },
      ],
      awaitDeposit: true,
    },
    { now: () => CREATED_AT },
  );
}

async function snapshot(reservationId: string) {
  const r = await owner.query<{ status: string }>(
    'select status::text as status from reservation where id = $1',
    [reservationId],
  );
  const occ = await owner.query<{ active: boolean }>(
    `select o.active from room_occupancy o join stay s on s.id = o.stay_id
      where s.reservation_id = $1 order by s.id`,
    [reservationId],
  );
  return { status: r.rows[0]!.status, occupancies: occ.rows.map((o) => o.active) };
}

async function audits(tenantId: string, action: string) {
  const { rows } = await owner.query<{
    actor_user_id: string | null;
    entity_id: string;
    metadata: Record<string, unknown>;
  }>(
    'select actor_user_id, entity_id, metadata from audit_log where tenant_id = $1 and action = $2',
    [tenantId, action],
  );
  return rows;
}

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  await owner.end();
  await db.$disconnect();
});

describe('expireDueReservations', () => {
  it('expira a PENDING vencida, libera o quarto e audita sem ator', async () => {
    const h = await hotel('basic');
    const roomId = await newRoom(h);
    const res = await pending(h, roomId);

    await withTenant(h.tenantId, async (tx) => {
      const free = await findAvailableRooms(tx, {
        tenantId: h.tenantId,
        startDate: CHECK_IN,
        endDate: CHECK_OUT,
      });
      expect(free.map((r) => r.roomId)).not.toContain(roomId);
    });

    const out = await expireDueReservations(owner, AFTER_HOLD);
    expect(out.expired).toBeGreaterThanOrEqual(1);

    expect(await snapshot(res.reservationId)).toEqual({ status: 'EXPIRED', occupancies: [false] });
    const rows = await audits(h.tenantId, 'reservation.expired');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.actor_user_id).toBeNull();
    expect(rows[0]!.entity_id).toBe(res.reservationId);
    expect(rows[0]!.metadata).toEqual({ code: res.code });

    // O quarto voltou a ficar livre: um novo occupy nas mesmas noites funciona.
    await withTenant(h.tenantId, async (tx) => {
      const free = await findAvailableRooms(tx, {
        tenantId: h.tenantId,
        startDate: CHECK_IN,
        endDate: CHECK_OUT,
      });
      expect(free.map((r) => r.roomId)).toContain(roomId);
      const stay = await tx.stay.findFirstOrThrow({
        where: { tenantId: h.tenantId, reservationId: res.reservationId },
        select: { id: true },
      });
      await occupy(tx, {
        tenantId: h.tenantId,
        roomId,
        startDate: CHECK_IN,
        endDate: CHECK_OUT,
        kind: 'STAY',
        stayId: stay.id,
      });
    });
  });

  it('não mexe em PENDING dentro do prazo nem em CONFIRMED', async () => {
    const h = await hotel('keep');
    const pendingRes = await pending(h, await newRoom(h));
    const confirmedRes = await pending(h, await newRoom(h));
    await confirmDeposit(h.headers, h.slug, {
      reservationId: confirmedRes.reservationId,
      method: 'PIX_MANUAL',
    });

    await expireDueReservations(owner, WITHIN_HOLD);
    expect(await snapshot(pendingRes.reservationId)).toEqual({
      status: 'PENDING',
      occupancies: [true],
    });

    // Mesmo depois do prazo, a CONFIRMED (sem prazo) continua como está.
    await expireDueReservations(owner, AFTER_HOLD);
    expect(await snapshot(confirmedRes.reservationId)).toEqual({
      status: 'CONFIRMED',
      occupancies: [true],
    });
    expect(await snapshot(pendingRes.reservationId)).toEqual({
      status: 'EXPIRED',
      occupancies: [false],
    });
  });

  it('não expira uma PENDING que já recebeu dinheiro (linha legada): pula e registra', async () => {
    const h = await hotel('paid');
    const paid = await pending(h, await newRoom(h));
    const unpaid = await pending(h, await newRoom(h));
    await owner.query(
      `insert into payment (id, tenant_id, reservation_id, kind, method, amount, status)
       values (gen_random_uuid(), $1, $2, 'DEPOSIT', 'CASH', 5000, 'APPROVED')`,
      [h.tenantId, paid.reservationId],
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const out = await expireDueReservations(owner, AFTER_HOLD);
      expect(out.skipped).toBeGreaterThanOrEqual(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(paid.reservationId));
    } finally {
      warn.mockRestore();
    }
    expect(await snapshot(paid.reservationId)).toEqual({ status: 'PENDING', occupancies: [true] });
    expect((await snapshot(unpaid.reservationId)).status).toBe('EXPIRED');
    expect((await audits(h.tenantId, 'reservation.expired')).map((r) => r.entity_id)).toEqual([
      unpaid.reservationId,
    ]);
    // Tira a linha do caminho das próximas execuções do job (banco compartilhado).
    await owner.query(`update reservation set status = 'CANCELLED' where id = $1`, [
      paid.reservationId,
    ]);
  });

  it('duas execuções seguidas expiram e auditam só uma vez', async () => {
    const h = await hotel('twice');
    const res = await pending(h, await newRoom(h));
    await expireDueReservations(owner, AFTER_HOLD);
    await expireDueReservations(owner, AFTER_HOLD);
    expect(await audits(h.tenantId, 'reservation.expired')).toHaveLength(1);
    expect((await snapshot(res.reservationId)).status).toBe('EXPIRED');
  });

  it('dois hotéis: expira os dois sem misturar', async () => {
    const a = await hotel('a');
    const b = await hotel('b');
    const resA = await pending(a, await newRoom(a));
    const resB = await pending(b, await newRoom(b));
    await expireDueReservations(owner, AFTER_HOLD);
    expect((await snapshot(resA.reservationId)).status).toBe('EXPIRED');
    expect((await snapshot(resB.reservationId)).status).toBe('EXPIRED');
    const auditA = await audits(a.tenantId, 'reservation.expired');
    const auditB = await audits(b.tenantId, 'reservation.expired');
    expect(auditA.map((r) => r.entity_id)).toEqual([resA.reservationId]);
    expect(auditB.map((r) => r.entity_id)).toEqual([resB.reservationId]);
  });

  it('corrida com a confirmação do sinal: estado final sempre consistente (10x)', async () => {
    const h = await hotel('race');
    for (let i = 0; i < 10; i++) {
      const res = await pending(h, await newRoom(h));
      await Promise.allSettled([
        confirmDeposit(h.headers, h.slug, {
          reservationId: res.reservationId,
          method: 'PIX_MANUAL',
        }),
        expireDueReservations(owner, AFTER_HOLD),
      ]);
      const snap = await snapshot(res.reservationId);
      if (snap.status === 'CONFIRMED') {
        expect(snap.occupancies).toEqual([true]);
      } else {
        expect(snap.status).toBe('EXPIRED');
        expect(snap.occupancies).toEqual([false]);
      }
    }
  });

  it('uma reserva com erro não trava as outras (mesmo hotel e outro hotel)', async () => {
    const a = await hotel('poison-a');
    const b = await hotel('poison-b');
    const bad = await pending(a, await newRoom(a));
    const sameTenant = await pending(a, await newRoom(a));
    const otherTenant = await pending(b, await newRoom(b));
    // Sem a ocupação, `release` lança NotFoundError só para esta reserva.
    await owner.query(
      `delete from room_occupancy where stay_id in (select id from stay where reservation_id = $1)`,
      [bad.reservationId],
    );
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const out = await expireDueReservations(owner, AFTER_HOLD);
      expect(out.failed).toBe(1);
      expect(error).toHaveBeenCalledWith(expect.stringContaining(bad.reservationId));
    } finally {
      error.mockRestore();
    }
    expect((await snapshot(bad.reservationId)).status).toBe('PENDING');
    expect((await snapshot(sameTenant.reservationId)).status).toBe('EXPIRED');
    expect((await snapshot(otherTenant.reservationId)).status).toBe('EXPIRED');
    // Limpa a reserva defeituosa para não quebrar as próximas execuções do job.
    await owner.query(`update reservation set status = 'CANCELLED' where id = $1`, [
      bad.reservationId,
    ]);
  });

  it('o job de produção roda de ponta a ponta pela conexão owner (ownerQuery)', async () => {
    const h = await hotel('prod');
    const res = await pending(h, await newRoom(h));
    const previous = process.env.DATABASE_URL_OWNER;
    process.env.DATABASE_URL_OWNER = ownerUrl();
    try {
      const out = await runExpireReservations({ now: () => AFTER_HOLD });
      expect(out.expired).toBeGreaterThanOrEqual(1);
      expect(out.failed).toBe(0);
      expect(await snapshot(res.reservationId)).toEqual({
        status: 'EXPIRED',
        occupancies: [false],
      });
    } finally {
      await closeOwner();
      if (previous === undefined) delete process.env.DATABASE_URL_OWNER;
      else process.env.DATABASE_URL_OWNER = previous;
    }
  });

  it('o job lança quando alguma reserva falhou, para o pg-boss registrar', async () => {
    const h = await hotel('throw');
    const bad = await pending(h, await newRoom(h));
    await owner.query(
      `delete from room_occupancy where stay_id in (select id from stay where reservation_id = $1)`,
      [bad.reservationId],
    );
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(runExpireReservations({ now: () => AFTER_HOLD }, owner)).rejects.toThrow(
        /não puderam expirar/,
      );
    } finally {
      error.mockRestore();
    }
    await owner.query(`update reservation set status = 'CANCELLED' where id = $1`, [
      bad.reservationId,
    ]);
  });
});
