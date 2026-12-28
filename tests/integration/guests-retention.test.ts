import { randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

let requestHeaders = new Headers();
vi.mock('next/headers', () => ({ headers: async () => requestHeaders }));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));

import { updatePrivacySettingsAction } from '@/app/(app)/[tenantSlug]/configuracoes/actions';
import { getPrivacySettings } from '@/modules/settings/settings';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { db } from '@/server/db/client';
import type { OwnerQuery } from '@/server/db/owner';
import { withTenant } from '@/server/db/tenant';
import { lookupHash, sealSecret } from '@/server/security/secrets';
import { runGuestsRetention } from '@/worker/jobs/guests-retention';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner, deleteTenantAsOwner } from '../setup/factories';

process.env.PAYMENTS_ENCRYPTION_KEY = randomBytes(32).toString('base64');

const PASSWORD = 'senha-super-segura';
/** 12:00 em São Paulo: "hoje" no hotel é 2034-03-10. */
const NOW = new Date('2034-03-10T15:00:00Z');
const CPF = '52998224725';
let owner: pg.Client;
const tenants: string[] = [];

/** Descoberta restrita aos hotéis do teste (os outros arquivos rodam no mesmo banco). */
function only(...tenantIds: string[]): OwnerQuery {
  return {
    async query<R extends Record<string, unknown>>() {
      return { rows: tenantIds.map((id) => ({ id })) as unknown as R[] };
    },
  };
}

interface Hotel {
  tenantId: string;
  slug: string;
  headers: Headers;
  roomTypeId: string;
  ratePlanId: string;
}

async function hotel(tag: string): Promise<Hotel> {
  const suffix = `ret-${tag}-${randomUUID().slice(0, 6)}`;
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
  const roomTypeId = randomUUID();
  await owner.query(
    `insert into room_type (id, tenant_id, name, base_occupancy, max_occupancy, base_price)
     values ($1, $2, 'Standard', 2, 3, 20000)`,
    [roomTypeId, reg.tenantId],
  );
  const ratePlanId = randomUUID();
  await owner.query(
    `insert into rate_plan (id, tenant_id, room_type_id, name, cancellation_policy)
     values ($1, $2, $3, 'Padrão', '{}'::jsonb)`,
    [ratePlanId, reg.tenantId, roomTypeId],
  );
  return {
    tenantId: reg.tenantId,
    slug,
    headers: await signInHeaders(email, PASSWORD),
    roomTypeId,
    ratePlanId,
  };
}

/** Reserva crua com uma estadia que sai em `checkOut` e uma foto de documento do hóspede. */
async function stayWithDocument(
  h: Hotel,
  status: string,
  checkIn: string,
  checkOut: string,
): Promise<{ reservationId: string; documentId: string }> {
  const guestId = randomUUID();
  const reservationId = randomUUID();
  await owner.query(`insert into guest (id, tenant_id, name) values ($1, $2, 'Hóspede')`, [
    guestId,
    h.tenantId,
  ]);
  await owner.query(
    `insert into reservation (id, tenant_id, code, guest_id, channel, status, total, policy_snapshot)
     values ($1, $2, $3, $4, 'DESK', $5, 10000, '{}')`,
    [reservationId, h.tenantId, randomUUID().slice(0, 6).toUpperCase(), guestId, status],
  );
  const roomId = (await createRoomAsOwner(owner, h.tenantId, h.roomTypeId)).id;
  await owner.query(
    `insert into stay (id, tenant_id, reservation_id, room_id, rate_plan_id, check_in, check_out,
                       adults, children, price_breakdown, total)
     values (gen_random_uuid(), $1, $2, $3, $4, $5, $6, 1, 0, '[]'::jsonb, 10000)`,
    [h.tenantId, reservationId, roomId, h.ratePlanId, checkIn, checkOut],
  );
  const documentId = randomUUID();
  await owner.query(
    `insert into guest_document
       (id, tenant_id, guest_id, reservation_id, kind, storage_key, mime, size_bytes, sha256,
        consent_version)
     values ($1, $2, $3, $4, 'FRONT', $5, 'image/jpeg', 3, $6, '2026-12-22')`,
    [documentId, h.tenantId, guestId, reservationId, `${h.tenantId}/${documentId}`, 'f'.repeat(64)],
  );
  return { reservationId, documentId };
}

async function deleteReasonOf(documentId: string): Promise<string | null> {
  const { rows } = await owner.query<{ delete_reason: string | null }>(
    'select delete_reason from guest_document where id = $1',
    [documentId],
  );
  return rows[0]!.delete_reason;
}

function form(values: Record<string, string>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(values)) data.set(key, value);
  return data;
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

describe('runGuestsRetention', () => {
  it('com prazo 0, apaga a foto de quem saiu ontem e não a de quem sai hoje nem de reserva ativa', async () => {
    const h = await hotel('zero');
    await owner.query(
      `insert into tenant_settings (tenant_id, document_retention_days, updated_at)
       values ($1, 0, now())`,
      [h.tenantId],
    );
    const yesterday = await stayWithDocument(h, 'CHECKED_OUT', '2034-03-07', '2034-03-09');
    const today = await stayWithDocument(h, 'CHECKED_OUT', '2034-03-08', '2034-03-10');
    const cancelled = await stayWithDocument(h, 'CANCELLED', '2034-03-01', '2034-03-03');
    const active = await stayWithDocument(h, 'CHECKED_IN', '2034-03-01', '2034-03-09');

    const result = await runGuestsRetention({ now: () => NOW }, only(h.tenantId));

    expect(result.documentsExpired).toBe(2);
    expect(await deleteReasonOf(yesterday.documentId)).toBe('RETENTION');
    expect(await deleteReasonOf(cancelled.documentId)).toBe('RETENTION');
    expect(await deleteReasonOf(today.documentId)).toBeNull();
    expect(await deleteReasonOf(active.documentId)).toBeNull();
  });

  it('com o prazo padrão (90 dias), a foto de quem saiu ontem fica', async () => {
    const h = await hotel('default');
    const recent = await stayWithDocument(h, 'CHECKED_OUT', '2034-03-07', '2034-03-09');
    const old = await stayWithDocument(h, 'CHECKED_OUT', '2033-11-01', '2033-12-09');

    const result = await runGuestsRetention({ now: () => NOW }, only(h.tenantId));

    expect(result.documentsExpired).toBe(1);
    expect(await deleteReasonOf(recent.documentId)).toBeNull();
    expect(await deleteReasonOf(old.documentId)).toBe('RETENTION');
  });

  it('preenche cpf_lookup e passport_lookup que faltam (hotel sem conexão FNRH); anonimizado fica', async () => {
    const h = await hotel('lookup');
    const withCpf = randomUUID();
    const withPassport = randomUUID();
    const anonymized = randomUUID();
    await owner.query(
      `insert into guest (id, tenant_id, name, cpf_enc) values ($1, $2, 'Com CPF', $3)`,
      [withCpf, h.tenantId, sealSecret(CPF)],
    );
    await owner.query(
      `insert into guest (id, tenant_id, name, document_type, document_number_enc)
       values ($1, $2, 'Com passaporte', 'PASSAPORTE', $3)`,
      [withPassport, h.tenantId, sealSecret('ab 123456')],
    );
    await owner.query(
      `insert into guest (id, tenant_id, name, cpf_enc, anonymized_at)
       values ($1, $2, 'Hóspede anonimizado', $3, now())`,
      [anonymized, h.tenantId, sealSecret(CPF)],
    );

    const result = await runGuestsRetention({ now: () => NOW }, only(h.tenantId));

    expect(result.lookupsFilled).toBe(2);
    const { rows } = await owner.query<{
      id: string;
      cpf_lookup: string | null;
      passport_lookup: string | null;
    }>('select id, cpf_lookup, passport_lookup from guest where tenant_id = $1', [h.tenantId]);
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get(withCpf)!.cpf_lookup).toBe(lookupHash(CPF));
    expect(byId.get(withPassport)!.passport_lookup).toBe(lookupHash('AB123456'));
    expect(byId.get(anonymized)!.cpf_lookup).toBeNull();

    // De novo: nada a preencher.
    expect((await runGuestsRetention({ now: () => NOW }, only(h.tenantId))).lookupsFilled).toBe(0);
  });
});

describe('updatePrivacySettingsAction', () => {
  it('1826 dias é recusado no campo; 30 dias e a escolha do pré-check-in gravam', async () => {
    const h = await hotel('privacy');
    requestHeaders = h.headers;

    const refused = await updatePrivacySettingsAction(
      h.slug,
      null,
      form({ documentRetentionDays: '1826', precheckinDocuments: 'REQUIRED' }),
    );
    expect(refused).toMatchObject({
      ok: false,
      fieldErrors: { documentRetentionDays: 'Informe de 0 a 1.825 dias.' },
    });
    expect(await withTenant(h.tenantId, (tx) => getPrivacySettings(tx, h.tenantId))).toEqual({
      documentRetentionDays: 90,
      precheckinDocuments: 'OPTIONAL',
    });

    const saved = await updatePrivacySettingsAction(
      h.slug,
      null,
      form({ documentRetentionDays: '30', precheckinDocuments: 'REQUIRED' }),
    );
    expect(saved).toMatchObject({ ok: true, message: 'Privacidade salva.' });
    expect(await withTenant(h.tenantId, (tx) => getPrivacySettings(tx, h.tenantId))).toEqual({
      documentRetentionDays: 30,
      precheckinDocuments: 'REQUIRED',
    });
    const { rows } = await owner.query<{ metadata: unknown }>(
      `select metadata from audit_log where tenant_id = $1 and action = 'settings.updated'`,
      [h.tenantId],
    );
    expect(rows.map((row) => row.metadata)).toEqual([
      { fields: ['documentRetentionDays', 'precheckinDocuments'] },
    ]);
  });

  it('preenche phone_lookup que falta pelo telefone na forma do WhatsApp', async () => {
    const h = await hotel('phone');
    const withPhone = randomUUID();
    await owner.query(
      `insert into guest (id, tenant_id, name, phone) values ($1, $2, 'Com telefone', '+5511987654321')`,
      [withPhone, h.tenantId],
    );

    const result = await runGuestsRetention({ now: () => NOW }, only(h.tenantId));

    expect(result.lookupsFilled).toBe(1);
    const { rows } = await owner.query<{ phone_lookup: string | null }>(
      'select phone_lookup from guest where id = $1',
      [withPhone],
    );
    expect(rows[0]!.phone_lookup).toBe(lookupHash('5511987654321'));
    expect((await runGuestsRetention({ now: () => NOW }, only(h.tenantId))).lookupsFilled).toBe(0);
  });
});
