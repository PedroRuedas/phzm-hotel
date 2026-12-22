import { randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ZodError } from 'zod';

import { addCompanion } from '@/modules/guests/companions';
import { getFicha } from '@/modules/guests/ficha';
import {
  deleteSensitive,
  revealSensitive,
  saveSensitive,
  SENSITIVE_CONSENT_VERSION,
  type SaveSensitiveInput,
} from '@/modules/guests/sensitive';
import { createRoomType } from '@/modules/inventory/inventory';
import { createDeskReservation } from '@/modules/reservations/desk';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { ForbiddenError, NotFoundError } from '@/server/auth/errors';
import { db } from '@/server/db/client';
import { SecretError } from '@/server/security/secrets';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner, deleteTenantAsOwner } from '../setup/factories';

process.env.PAYMENTS_ENCRYPTION_KEY = randomBytes(32).toString('base64');

const PASSWORD = 'senha-super-segura';
const NOW = new Date('2034-02-01T12:00:00.000Z');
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

// Slugs `hotel-sns-*` com sufixo aleatório: o banco de teste é compartilhado.
async function hotel(tag: string): Promise<Hotel> {
  const suffix = `sns-${tag}-${randomUUID().slice(0, 6)}`;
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

async function reservation(h: Hotel) {
  const roomId = (await createRoomAsOwner(owner, h.tenantId, h.roomTypeId)).id;
  const created = await createDeskReservation(h.headers, h.slug, {
    guest: { name: 'Carlos Pereira' },
    stays: [
      {
        roomId,
        ratePlanId: h.ratePlanId,
        checkIn: '2034-02-10',
        checkOut: '2034-02-12',
        adults: 2,
        children: 0,
      },
    ],
  });
  const { rows } = await owner.query<{ guest_id: string }>(
    'select guest_id from reservation where id = $1',
    [created.reservationId],
  );
  return { ...created, guestId: rows[0]!.guest_id };
}

async function auditOf(tenantId: string, action: string) {
  const { rows } = await owner.query<{ metadata: Record<string, unknown> }>(
    `select metadata from audit_log where tenant_id = $1 and action = $2 order by created_at`,
    [tenantId, action],
  );
  return rows.map((r) => r.metadata);
}

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  for (const id of tenants) await deleteTenantAsOwner(owner, id);
  await owner.end();
  await db.$disconnect();
});

describe('dados sensíveis do hóspede', () => {
  it('grava cifrado, mostra com audit só do id e remove', async () => {
    const h = await hotel('save');
    const r = await reservation(h);
    const target = { reservationId: r.reservationId, guestId: r.guestId };

    expect(await revealSensitive(h.desk, h.slug, target)).toBeNull();
    const saved = await saveSensitive(
      h.desk,
      h.slug,
      {
        ...target,
        guestAsked: true,
        data: { race: 'PARDA', disability: 'SIM', disabilityType: 'VISUAL' },
      },
      NOW,
    );
    expect(saved.fields).toEqual(['race', 'disability', 'disabilityType']);

    const { rows } = await owner.query<{
      race_enc: string;
      disability_enc: string;
      consent_version: string;
      source: string;
      consented_by: string;
    }>(
      `select race_enc, disability_enc, consent_version, source::text, consented_by::text
         from guest_sensitive where guest_id = $1`,
      [r.guestId],
    );
    expect(rows[0]!.race_enc.startsWith('v1.')).toBe(true);
    expect(rows[0]!.race_enc).not.toContain('PARDA');
    expect(rows[0]!.disability_enc).not.toContain('SIM');
    expect(rows[0]).toMatchObject({
      consent_version: SENSITIVE_CONSENT_VERSION,
      source: 'DESK',
      consented_by: 'DESK',
    });

    const view = await revealSensitive(h.desk, h.slug, target);
    expect(view).toMatchObject({
      race: 'PARDA',
      disability: 'SIM',
      disabilityType: 'VISUAL',
      consentVersion: SENSITIVE_CONSENT_VERSION,
      consentedBy: 'DESK',
    });
    expect(view!.consentAt.toISOString()).toBe(NOW.toISOString());
    expect(await auditOf(h.tenantId, 'guest.sensitive_viewed')).toEqual([
      { guestId: r.guestId },
      { guestId: r.guestId },
    ]);
    const updated = await auditOf(h.tenantId, 'guest.sensitive_updated');
    expect(updated).toEqual([
      { guestId: r.guestId, fields: ['race', 'disability', 'disabilityType'] },
    ]);
    const raw = JSON.stringify(updated);
    for (const code of ['PARDA', 'SIM', 'VISUAL']) expect(raw).not.toContain(code);

    // Só o que mudou.
    const again = await saveSensitive(h.desk, h.slug, {
      ...target,
      guestAsked: true,
      data: { race: 'PARDA', disability: 'NAO' },
    });
    expect(again.fields).toEqual(['disability', 'disabilityType']);

    const ficha = await getFicha(h.desk, h.slug, r.code);
    expect(ficha.guests[0]!.hasSensitive).toBe(true);

    expect(await deleteSensitive(h.desk, h.slug, target)).toEqual({ deleted: true });
    expect(await deleteSensitive(h.desk, h.slug, target)).toEqual({ deleted: false });
    expect(await revealSensitive(h.desk, h.slug, target)).toBeNull();
    expect(await auditOf(h.tenantId, 'guest.sensitive_deleted')).toEqual([{ guestId: r.guestId }]);
    expect((await getFicha(h.desk, h.slug, r.code)).guests[0]!.hasSensitive).toBe(false);
  });

  it('selo copiado para outro hóspede não abre', async () => {
    const h = await hotel('moved');
    const r = await reservation(h);
    const companion = await addCompanion(h.desk, h.slug, {
      reservationId: r.reservationId,
      data: { name: 'Ana Pereira' },
    });
    await saveSensitive(h.desk, h.slug, {
      reservationId: r.reservationId,
      guestId: r.guestId,
      guestAsked: true,
      data: { race: 'PRETA' },
    });
    await owner.query(
      `insert into guest_sensitive (guest_id, tenant_id, race_enc, consent_version, consent_at, source, consented_by, updated_at)
       select $1, tenant_id, race_enc, consent_version, consent_at, source, consented_by, now()
         from guest_sensitive where guest_id = $2`,
      [companion.guestId, r.guestId],
    );
    await expect(
      revealSensitive(h.desk, h.slug, {
        reservationId: r.reservationId,
        guestId: companion.guestId,
      }),
    ).rejects.toBeInstanceOf(SecretError);
  });

  it('formato: SIM sem tipo, NAO com tipo e sem "o hóspede pediu" dão ZodError', async () => {
    const h = await hotel('zod');
    const r = await reservation(h);
    const base = { reservationId: r.reservationId, guestId: r.guestId, guestAsked: true as const };
    const fail = (input: unknown) =>
      saveSensitive(h.desk, h.slug, input as SaveSensitiveInput).catch((e: unknown) => e);

    const noType = await fail({ ...base, data: { disability: 'SIM' } });
    expect(noType).toBeInstanceOf(ZodError);
    expect((noType as ZodError).issues[0]!.path).toEqual(['data', 'disabilityType']);
    expect(
      await fail({ ...base, data: { disability: 'NAO', disabilityType: 'FISICA' } }),
    ).toBeInstanceOf(ZodError);
    const noAsk = await fail({
      reservationId: r.reservationId,
      guestId: r.guestId,
      data: { race: 'PARDA' },
    });
    expect(noAsk).toBeInstanceOf(ZodError);
    expect((noAsk as ZodError).issues[0]!.path).toEqual(['guestAsked']);
    const { rowCount } = await owner.query('select 1 from guest_sensitive where guest_id = $1', [
      r.guestId,
    ]);
    expect(rowCount).toBe(0);
  });

  it('hóspede de outra reserva é 404; a Limpeza é recusada nas três', async () => {
    const h = await hotel('deny');
    const first = await reservation(h);
    const second = await reservation(h);
    await expect(
      revealSensitive(h.desk, h.slug, {
        reservationId: first.reservationId,
        guestId: second.guestId,
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
    const target = { reservationId: first.reservationId, guestId: first.guestId };
    await expect(revealSensitive(h.cleaning, h.slug, target)).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    await expect(
      saveSensitive(h.cleaning, h.slug, { ...target, guestAsked: true, data: { race: 'PARDA' } }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    await expect(deleteSensitive(h.cleaning, h.slug, target)).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    expect(await auditOf(h.tenantId, 'guest.sensitive_viewed')).toEqual([]);
  });
});
