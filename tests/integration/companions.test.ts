import { randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createRoomType } from '@/modules/inventory/inventory';
import { addCompanion, CompanionLimitError, removeCompanion } from '@/modules/guests/companions';
import { getFicha, saveFicha } from '@/modules/guests/ficha';
import { ANONYMIZED_NAME } from '@/modules/guests/lgpd';
import { guestCapacity, reservationGuests } from '@/modules/guests/reservation-guests';
import { createDeskReservation } from '@/modules/reservations/desk';
import { InvalidTransitionError } from '@/modules/reservations/shared';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { ForbiddenError, NotFoundError } from '@/server/auth/errors';
import { db } from '@/server/db/client';
import { withTenant } from '@/server/db/tenant';
import { lookupHash } from '@/server/security/secrets';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner, deleteTenantAsOwner } from '../setup/factories';

process.env.PAYMENTS_ENCRYPTION_KEY = randomBytes(32).toString('base64');

const PASSWORD = 'senha-super-segura';
let owner: pg.Client;
const tenants: string[] = [];

interface Hotel {
  tenantId: string;
  slug: string;
  headers: Headers;
  desk: Headers;
  cleaning: Headers;
  roomTypeId: string;
  ratePlanId: string;
}

async function member(tenantId: string, tag: string, role: string): Promise<Headers> {
  const email = `${tag}@example.com`;
  const res = await getAuth().api.signUpEmail({ body: { name: tag, email, password: PASSWORD } });
  await owner.query(
    `insert into member (id, organization_id, user_id, role, created_at)
     values (gen_random_uuid(), $1, $2, $3, now())`,
    [tenantId, res.user.id, role],
  );
  return signInHeaders(email, PASSWORD);
}

// Slugs `hotel-acp-*` com sufixo aleatório: o banco de teste é compartilhado.
async function hotel(tag: string): Promise<Hotel> {
  const suffix = `acp-${tag}-${randomUUID().slice(0, 6)}`;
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
  tenants.push(reg.tenantId);
  const headers = await signInHeaders(email, PASSWORD);
  const type = await createRoomType(headers, slug, {
    name: 'Família',
    baseOccupancy: 2,
    maxOccupancy: 4,
    basePrice: 25000,
  });
  const { rows } = await owner.query<{ id: string }>(
    'select id from rate_plan where room_type_id = $1',
    [type.id],
  );
  return {
    tenantId: reg.tenantId,
    slug,
    headers,
    desk: await member(reg.tenantId, `${suffix}-recepcao`, 'front_desk'),
    cleaning: await member(reg.tenantId, `${suffix}-limpeza`, 'housekeeping'),
    roomTypeId: type.id,
    ratePlanId: rows[0]!.id,
  };
}

/** Reserva para 2 adultos e 1 criança: cabem o principal e mais 2 acompanhantes. */
async function reservation(h: Hotel) {
  const roomId = (await createRoomAsOwner(owner, h.tenantId, h.roomTypeId)).id;
  return createDeskReservation(h.headers, h.slug, {
    guest: { name: 'Carlos Pereira' },
    stays: [
      {
        roomId,
        ratePlanId: h.ratePlanId,
        checkIn: '2034-02-10',
        checkOut: '2034-02-12',
        adults: 2,
        children: 1,
      },
    ],
  });
}

const companion = (name: string) => ({
  name,
  nationalityCountry: 'BR',
  gender: 'MULHER',
  birthDate: '1990-03-04',
});

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  for (const id of tenants) await deleteTenantAsOwner(owner, id);
  await owner.end();
  await db.$disconnect();
});

describe('hóspedes da reserva', () => {
  it('reserva inserida por SQL sem a linha: o principal vem de Reservation.guestId', async () => {
    const h = await hotel('raw');
    const guestId = randomUUID();
    const reservationId = randomUUID();
    await owner.query(`insert into guest (id, tenant_id, name) values ($1, $2, 'Hóspede Cru')`, [
      guestId,
      h.tenantId,
    ]);
    await owner.query(
      `insert into reservation (id, tenant_id, code, guest_id, channel, status, total, policy_snapshot)
       values ($1, $2, $3, $4, 'DESK', 'CONFIRMED', 10000, '{}')`,
      [reservationId, h.tenantId, randomUUID().slice(0, 6).toUpperCase(), guestId],
    );
    const rows = await withTenant(h.tenantId, (tx) =>
      reservationGuests(tx, h.tenantId, reservationId),
    );
    expect(rows).toEqual([
      {
        guestId,
        isPrimary: true,
        guardianGuestId: null,
        position: 0,
        fnrhHospedeId: null,
        fnrhExcludedAt: null,
        fnrhExcludedReason: null,
        fnrhCheckedOutAt: null,
        linkId: null,
      },
    ]);
  });

  it('a reserva do balcão grava exatamente uma linha do principal; capacidade conta todos', async () => {
    const h = await hotel('desk');
    const { reservationId } = await reservation(h);
    const { rows } = await owner.query<{ guest_id: string; is_primary: boolean; position: number }>(
      'select guest_id, is_primary, position from reservation_guest where reservation_id = $1',
      [reservationId],
    );
    const primary = await owner.query<{ guest_id: string }>(
      'select guest_id from reservation where id = $1',
      [reservationId],
    );
    expect(rows).toEqual([{ guest_id: primary.rows[0]!.guest_id, is_primary: true, position: 0 }]);
    const capacity = await withTenant(h.tenantId, (tx) =>
      guestCapacity(tx, h.tenantId, reservationId),
    );
    expect(capacity).toBe(3);
  });

  it('acompanhantes até o limite; o terceiro é recusado; audit só com o id', async () => {
    const h = await hotel('limit');
    const { reservationId, code } = await reservation(h);
    const a = await addCompanion(h.desk, h.slug, {
      reservationId,
      data: companion('Ana Pereira'),
    });
    const b = await addCompanion(h.desk, h.slug, {
      reservationId,
      data: { ...companion('Bruno Pereira'), birthDate: '2025-01-01' },
      guardianGuestId: a.guestId,
    });
    await expect(
      addCompanion(h.desk, h.slug, { reservationId, data: companion('Clara Pereira') }),
    ).rejects.toBeInstanceOf(CompanionLimitError);

    const view = await getFicha(h.desk, h.slug, code);
    expect(view.capacity).toBe(3);
    expect(view.guests.map((g) => [g.values.name, g.isPrimary])).toEqual([
      ['Carlos Pereira', true],
      ['Ana Pereira', false],
      ['Bruno Pereira', false],
    ]);
    expect(view.guests[2]!.guardianGuestId).toBe(a.guestId);
    // Menor com responsável que é hóspede da reserva: o documento do responsável não falta.
    expect(view.guests[2]!.status.missing).not.toContain('Documento do responsável');

    const audit = await owner.query<{ entity_id: string; metadata: Record<string, unknown> }>(
      `select entity_id, metadata from audit_log
        where tenant_id = $1 and action = 'guest.companion_added' order by created_at`,
      [h.tenantId],
    );
    expect(audit.rows.map((r) => r.metadata)).toEqual([
      { guestId: a.guestId },
      { guestId: b.guestId },
    ]);
  });

  it('não remove o principal nem quem já foi ao governo; remover anonimiza e marca documentos', async () => {
    const h = await hotel('remove');
    const { reservationId } = await reservation(h);
    const primary = (
      await owner.query<{ guest_id: string }>('select guest_id from reservation where id = $1', [
        reservationId,
      ])
    ).rows[0]!.guest_id;
    await expect(
      removeCompanion(h.desk, h.slug, { reservationId, guestId: primary }),
    ).rejects.toBeInstanceOf(InvalidTransitionError);

    const sent = await addCompanion(h.desk, h.slug, {
      reservationId,
      data: companion('Ana Pereira'),
    });
    await owner.query(`update reservation_guest set fnrh_hospede_id = 'H-1' where guest_id = $1`, [
      sent.guestId,
    ]);
    const error = await removeCompanion(h.desk, h.slug, {
      reservationId,
      guestId: sent.guestId,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidTransitionError);
    expect((error as Error).message).toBe('Este hóspede já foi enviado ao governo.');

    const gone = await addCompanion(h.desk, h.slug, {
      reservationId,
      data: companion('Bruno Pereira'),
    });
    await owner.query(
      `insert into guest_document (id, tenant_id, guest_id, reservation_id, kind, mime, size_bytes, consent_version)
       values (gen_random_uuid(), $1, $2, $3, 'FRONT', 'image/jpeg', 100, 'v1')`,
      [h.tenantId, gone.guestId, reservationId],
    );
    await removeCompanion(h.desk, h.slug, { reservationId, guestId: gone.guestId });

    const g = await owner.query<{ name: string; anonymized: boolean; birth_date: string | null }>(
      'select name, anonymized_at is not null as anonymized, birth_date from guest where id = $1',
      [gone.guestId],
    );
    expect(g.rows[0]).toEqual({ name: ANONYMIZED_NAME, anonymized: true, birth_date: null });
    const doc = await owner.query<{ reason: string; deleted: boolean }>(
      `select delete_reason::text as reason, deleted_at is not null as deleted
         from guest_document where guest_id = $1`,
      [gone.guestId],
    );
    expect(doc.rows).toEqual([{ reason: 'MANUAL', deleted: true }]);
    const links = await owner.query('select 1 from reservation_guest where guest_id = $1', [
      gone.guestId,
    ]);
    expect(links.rowCount).toBe(0);
    const audit = await owner.query<{ metadata: Record<string, unknown> }>(
      `select metadata from audit_log where tenant_id = $1 and action = 'guest.companion_removed'`,
      [h.tenantId],
    );
    expect(audit.rows.map((r) => r.metadata)).toEqual([{ guestId: gone.guestId }]);
  });

  it('ficha por hóspede: hóspede de outra reserva é 404; o CPF grava o hash de busca', async () => {
    const h = await hotel('ficha');
    const first = await reservation(h);
    const second = await reservation(h);
    const other = (
      await owner.query<{ guest_id: string }>('select guest_id from reservation where id = $1', [
        second.reservationId,
      ])
    ).rows[0]!.guest_id;
    await expect(
      saveFicha(h.desk, h.slug, {
        reservationId: first.reservationId,
        guestId: other,
        data: companion('Intrusa'),
      }),
    ).rejects.toBeInstanceOf(NotFoundError);

    const { guestId } = await addCompanion(h.desk, h.slug, {
      reservationId: first.reservationId,
      data: companion('Ana Pereira'),
    });
    await saveFicha(h.desk, h.slug, {
      reservationId: first.reservationId,
      guestId,
      data: { ...companion('Ana Pereira'), cpf: '123.456.789-09' },
    });
    const { rows } = await owner.query<{ cpf_lookup: string | null }>(
      'select cpf_lookup from guest where id = $1',
      [guestId],
    );
    expect(rows[0]!.cpf_lookup).toBe(lookupHash('12345678909'));
  });

  it('a Limpeza não adiciona nem remove acompanhante', async () => {
    const h = await hotel('deny');
    const { reservationId } = await reservation(h);
    await expect(
      addCompanion(h.cleaning, h.slug, { reservationId, data: companion('Ana Pereira') }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    await expect(
      removeCompanion(h.cleaning, h.slug, { reservationId, guestId: randomUUID() }),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });
});
