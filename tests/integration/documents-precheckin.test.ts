import { randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', () => ({ headers: async () => new Headers() }));

process.env.PAYMENTS_ENCRYPTION_KEY = randomBytes(32).toString('base64');

import { POST as uploadRoute } from '@/app/pre-checkin/[token]/documentos/route';
import { DocumentError } from '@/modules/documents/documents';
import {
  findPrecheckin,
  issuePrecheckinLink,
  submitPrecheckin,
  uploadPrecheckinDocument,
  type PrecheckinSubmission,
  type UploadPrecheckinDocumentInput,
} from '@/modules/guests/precheckin';
import { createRoomType } from '@/modules/inventory/inventory';
import { createDeskReservation } from '@/modules/reservations/desk';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { NotFoundError } from '@/server/auth/errors';
import { db } from '@/server/db/client';
import { RateLimitedError } from '@/server/security/rate-limit';
import { setStorageForTests } from '@/server/storage/get-storage';
import { MemoryStorage } from '@/server/storage/memory-storage';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner, deleteTenantAsOwner } from '../setup/factories';

const PASSWORD = 'senha-super-segura';
const APP = 'http://localhost:3000';
/** Antes da chegada (2034-02-10); a saída é 2034-02-12. */
const NOW = new Date('2034-02-01T15:00:00Z');
let owner: pg.Client;
let storage: MemoryStorage;
const tenants: string[] = [];

function jpeg(size = 200): Uint8Array {
  const bytes = new Uint8Array(randomBytes(size));
  bytes.set([0xff, 0xd8, 0xff, 0xe0], 0);
  return bytes;
}

interface Hotel {
  tenantId: string;
  slug: string;
  desk: Headers;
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

// Slugs `hotel-pdoc-*` com sufixo aleatório: o banco de teste é compartilhado.
async function hotel(tag: string): Promise<Hotel> {
  const suffix = `pdoc-${tag}-${randomUUID().slice(0, 6)}`;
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
    desk: await member(reg.tenantId, `${suffix}-recepcao`, 'front_desk'),
    roomTypeId: type.id,
    ratePlanId: rows[0]!.id,
  };
}

/** Reserva para 2 pessoas (capacidade 2: slots 0 e 1) e o token do link. */
async function withLink(h: Hotel) {
  const roomId = (await createRoomAsOwner(owner, h.tenantId, h.roomTypeId)).id;
  const created = await createDeskReservation(h.desk, h.slug, {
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
  const link = await issuePrecheckinLink(
    h.desk,
    h.slug,
    { reservationId: created.reservationId },
    NOW,
  );
  return { ...created, token: tokenOf(link.url) };
}

const tokenOf = (url: string) => /\/pre-checkin\/([^/?#]+)$/.exec(url)![1]!;
const ip = () => `10.88.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;

function input(
  token: string,
  over: Partial<UploadPrecheckinDocumentInput> = {},
): UploadPrecheckinDocumentInput {
  return {
    token,
    slot: 0,
    kind: 'FRONT',
    consent: true,
    contentType: 'image/jpeg',
    bytes: jpeg(),
    ip: ip(),
    ...over,
  };
}

const upload = (i: UploadPrecheckinDocumentInput) =>
  uploadPrecheckinDocument(i, { now: () => NOW });

async function routeUpload(token: string, query: Record<string, string>) {
  const params = new URLSearchParams(query);
  const request = new Request(`${APP}/pre-checkin/${token}/documentos?${params}`, {
    method: 'POST',
    headers: { origin: APP, 'content-type': 'image/jpeg', 'x-real-ip': ip() },
    body: new Uint8Array(jpeg()),
  });
  const response = await uploadRoute(request, { params: Promise.resolve({ token }) });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function documentRows(tenantId: string) {
  const { rows } = await owner.query<{
    id: string;
    guest_id: string | null;
    pre_checkin_id: string | null;
    slot: number | null;
    kind: string;
    upload_token_prefix: string | null;
    uploaded_by_user_id: string | null;
    deleted_at: Date | null;
    delete_reason: string | null;
  }>('select * from guest_document where tenant_id = $1 order by created_at', [tenantId]);
  return rows;
}

const CPF = '529.982.247-25';
const full = {
  name: 'Carlos Pereira da Silva',
  phone: '+5511987654321',
  email: 'carlos.pereira@example.com',
  nationalityCountry: 'BR',
  residenceCountry: 'BR',
  gender: 'HOMEM',
  birthDate: '1985-03-20',
  cpf: CPF,
  zipCode: '01310-100',
  street: 'Avenida Paulista',
  number: '1000',
  district: 'Bela Vista',
  cityCode: '3550308',
  cityName: 'São Paulo',
  state: 'SP',
  travelReason: 'LAZER_FERIAS',
  transportMode: 'AVIAO',
};

/** O envio só do principal (slot 0). */
function primary(data: Record<string, unknown>, consent: boolean): PrecheckinSubmission {
  return { consent, guests: [{ slot: 0, data }] };
}

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

beforeEach(() => {
  storage = new MemoryStorage();
  setStorageForTests(storage);
});

afterEach(() => {
  setStorageForTests(null);
});

afterAll(async () => {
  for (const id of tenants) await deleteTenantAsOwner(owner, id);
  await owner.query(`delete from rate_limit_hit where key like 'precheckin:%'`);
  await owner.end();
  await db.$disconnect();
});

describe('upload de documento pelo link do pré-check-in', () => {
  it('grava a linha solta com slot, prefixo do token, sem usuário e com audit sem ator', async () => {
    const h = await hotel('ok');
    const r = await withLink(h);
    const { documentId } = await upload(input(r.token));

    const [row] = await documentRows(h.tenantId);
    expect(row!.id).toBe(documentId);
    expect(row!.guest_id).toBeNull();
    expect(row!.pre_checkin_id).not.toBeNull();
    expect(row!.slot).toBe(0);
    expect(row!.upload_token_prefix).toHaveLength(16);
    expect(row!.uploaded_by_user_id).toBeNull();
    expect(storage.objects.get(`${h.tenantId}/${documentId}`)![0]).toBe(0x01);

    const { rows } = await owner.query<{
      actor_user_id: string | null;
      metadata: Record<string, unknown>;
    }>(
      `select actor_user_id, metadata from audit_log
        where tenant_id = $1 and action = 'guest.document_uploaded'`,
      [h.tenantId],
    );
    expect(rows).toEqual([
      {
        actor_user_id: null,
        metadata: { documentId, slot: 0, kind: 'FRONT', mime: 'image/jpeg', sizeBytes: 200 },
      },
    ]);
  });

  it('slot de acompanhante sem companionAuthorized é recusado; com ele, aceito', async () => {
    const h = await hotel('comp');
    const r = await withLink(h);
    const refused = await upload(input(r.token, { slot: 1 })).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(DocumentError);
    expect((refused as DocumentError).code).toBe('COMPANION_CONSENT');
    expect(await documentRows(h.tenantId)).toHaveLength(0);

    await upload(input(r.token, { slot: 1, companionAuthorized: true }));
    expect(await documentRows(h.tenantId)).toHaveLength(1);
  });

  it('slot igual à capacidade da reserva é recusado', async () => {
    const h = await hotel('cap');
    const r = await withLink(h);
    const refused = await upload(input(r.token, { slot: 2, companionAuthorized: true })).catch(
      (e: unknown) => e,
    );
    expect(refused).toBeInstanceOf(DocumentError);
    expect((refused as DocumentError).code).toBe('SLOT');
    expect(await documentRows(h.tenantId)).toHaveLength(0);
  });

  it('o 21º upload pelo mesmo token em 10 min é barrado pelo limite', async () => {
    const h = await hotel('rate');
    const r = await withLink(h);
    for (let i = 0; i < 20; i++) await upload(input(r.token));
    await expect(upload(input(r.token))).rejects.toBeInstanceOf(RateLimitedError);
  });

  it('o 4º documento ativo do mesmo slot é recusado', async () => {
    const h = await hotel('slotmax');
    const r = await withLink(h);
    await upload(input(r.token, { kind: 'FRONT' }));
    await upload(input(r.token, { kind: 'BACK' }));
    await upload(input(r.token, { kind: 'PASSPORT' }));
    const refused = await upload(input(r.token, { kind: 'OTHER' })).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(DocumentError);
    expect((refused as DocumentError).code).toBe('SLOT_LIMIT');
    expect((refused as DocumentError).status).toBe(409);
    // Trocar um tipo que já existe continua valendo (substitui, não soma).
    await upload(input(r.token, { kind: 'BACK' }));
  });

  it('reenviar (0, FRONT) marca o anterior como ORPHAN', async () => {
    const h = await hotel('replace');
    const r = await withLink(h);
    const first = await upload(input(r.token));
    const second = await upload(input(r.token));
    const rows = await documentRows(h.tenantId);
    const old = rows.find((row) => row.id === first.documentId)!;
    const current = rows.find((row) => row.id === second.documentId)!;
    expect(old.deleted_at).not.toBeNull();
    expect(old.delete_reason).toBe('ORPHAN');
    expect(current.deleted_at).toBeNull();
  });

  it('reemitir o link marca os documentos soltos como ORPHAN e mantém o id do pré-check-in', async () => {
    const h = await hotel('reissue');
    const r = await withLink(h);
    await upload(input(r.token, { kind: 'FRONT' }));
    await upload(input(r.token, { kind: 'BACK' }));
    const before = await owner.query<{ id: string; issued_at: Date }>(
      'select id, issued_at from pre_checkin where reservation_id = $1',
      [r.reservationId],
    );

    const later = new Date(NOW.getTime() + 60_000);
    const link = await issuePrecheckinLink(
      h.desk,
      h.slug,
      { reservationId: r.reservationId },
      later,
    );
    const after = await owner.query<{ id: string; issued_at: Date }>(
      'select id, issued_at from pre_checkin where reservation_id = $1',
      [r.reservationId],
    );
    expect(after.rows[0]!.id).toBe(before.rows[0]!.id);
    expect(after.rows[0]!.issued_at.toISOString()).toBe(later.toISOString());

    const rows = await documentRows(h.tenantId);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.deleted_at).not.toBeNull();
      expect(row.delete_reason).toBe('ORPHAN');
    }
    // O token antigo não sobe mais nada; o novo sobe.
    await expect(upload(input(r.token))).rejects.toBeInstanceOf(NotFoundError);
    await upload(input(tokenOf(link.url)));
  });

  it('pré-check-in já enviado: a rota responde o mesmo 404 do token desconhecido', async () => {
    const h = await hotel('submitted');
    const r = await withLink(h);
    await submitPrecheckin(r.token, primary(full, true), ip(), NOW);

    const query = { slot: '0', kind: 'FRONT', consent: '1' };
    const submitted = await routeUpload(r.token, query);
    const unknown = await routeUpload(randomBytes(32).toString('base64url'), query);
    expect(submitted.status).toBe(404);
    expect(submitted).toEqual(unknown);
    expect(await documentRows(h.tenantId)).toHaveLength(0);
  });

  it('a rota responde 200 com o id e recusa Origin de fora (403)', async () => {
    const h = await hotel('route');
    const r = await withLink(h);
    const ok = await routeUpload(r.token, { slot: '0', kind: 'FRONT', consent: '1' });
    expect(ok.status).toBe(200);
    expect(ok.body.ok).toBe(true);

    const request = new Request(
      `${APP}/pre-checkin/${r.token}/documentos?slot=0&kind=FRONT&consent=1`,
      {
        method: 'POST',
        headers: { origin: 'https://evil.example', 'content-type': 'image/jpeg' },
        body: new Uint8Array(jpeg()),
      },
    );
    const evil = await uploadRoute(request, { params: Promise.resolve({ token: r.token }) });
    expect(evil.status).toBe(403);

    const noConsent = await routeUpload(r.token, { slot: '0', kind: 'FRONT' });
    expect(noConsent.status).toBe(400);
    expect(await documentRows(h.tenantId)).toHaveLength(1);
  });
});

describe('findPrecheckin com documentos', () => {
  it('traz capacidade, cadastrados e o modo de documentos; sem storage, OFF', async () => {
    const h = await hotel('view');
    const r = await withLink(h);
    const view = await findPrecheckin(r.token, NOW);
    expect(view!.capacity).toBe(2);
    expect(view!.registeredCount).toBe(1);
    expect(view!.documentsMode).toBe('OPTIONAL');

    await owner.query(
      `insert into tenant_settings (tenant_id, precheckin_documents, updated_at) values ($1, 'REQUIRED', now())
       on conflict (tenant_id) do update set precheckin_documents = 'REQUIRED'`,
      [h.tenantId],
    );
    expect((await findPrecheckin(r.token, NOW))!.documentsMode).toBe('REQUIRED');

    setStorageForTests(null);
    expect((await findPrecheckin(r.token, NOW))!.documentsMode).toBe('OFF');
  });
});
