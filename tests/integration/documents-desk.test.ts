import { createHash, randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', () => ({ headers: async () => new Headers() }));

process.env.PAYMENTS_ENCRYPTION_KEY = randomBytes(32).toString('base64');

import { GET as viewRoute } from '@/app/(app)/[tenantSlug]/reservas/[code]/documentos/[id]/route';
import { POST as uploadRoute } from '@/app/(app)/[tenantSlug]/reservas/[code]/documentos/route';
import { deleteDocument, listGuestDocuments } from '@/modules/documents/documents';
import { addCompanion } from '@/modules/guests/companions';
import { createRoomType } from '@/modules/inventory/inventory';
import { createDeskReservation } from '@/modules/reservations/desk';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { db } from '@/server/db/client';
import { withTenant } from '@/server/db/tenant';
import { setStorageForTests } from '@/server/storage/get-storage';
import { MemoryStorage } from '@/server/storage/memory-storage';
import { type ObjectStorage, StorageError } from '@/server/storage/storage';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner, deleteTenantAsOwner } from '../setup/factories';

const PASSWORD = 'senha-super-segura';
const APP = 'http://localhost:3000';
let owner: pg.Client;
let storage: MemoryStorage;
const tenants: string[] = [];

const STORAGE_COPY = 'Não deu para guardar o arquivo agora. Tente de novo em instantes.';

function jpeg(size = 200): Uint8Array {
  const bytes = new Uint8Array(randomBytes(size));
  bytes.set([0xff, 0xd8, 0xff, 0xe0], 0);
  return bytes;
}

function png(): Uint8Array {
  const bytes = new Uint8Array(randomBytes(200));
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  return bytes;
}

function pdf(): Uint8Array {
  const bytes = new Uint8Array(randomBytes(200));
  bytes.set(new TextEncoder().encode('%PDF-1.7\n'), 0);
  return bytes;
}

function heic(): Uint8Array {
  const bytes = new Uint8Array(randomBytes(200));
  bytes.set([0, 0, 0, 0x18, ...new TextEncoder().encode('ftypheic')], 0);
  return bytes;
}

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

// Slugs `hotel-doc-*` com sufixo aleatório: o banco de teste é compartilhado.
async function hotel(tag: string): Promise<Hotel> {
  const suffix = `doc-${tag}-${randomUUID().slice(0, 6)}`;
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

function withCookies(auth: Headers | null, extra: Record<string, string>): Headers {
  const headers = new Headers(extra);
  const cookie = auth?.get('cookie');
  if (cookie) headers.set('cookie', cookie);
  return headers;
}

interface UploadOptions {
  auth: Headers | null;
  slug: string;
  code: string;
  guestId: string;
  bytes: Uint8Array;
  contentType?: string;
  kind?: string;
  consent?: boolean;
  origin?: string;
}

async function upload(o: UploadOptions) {
  const params = new URLSearchParams({ guest: o.guestId, kind: o.kind ?? 'FRONT' });
  if (o.consent !== false) params.set('consent', '1');
  const request = new Request(`${APP}/${o.slug}/reservas/${o.code}/documentos?${params}`, {
    method: 'POST',
    headers: withCookies(o.auth, {
      origin: o.origin ?? APP,
      'content-type': o.contentType ?? 'image/jpeg',
    }),
    body: new Uint8Array(o.bytes),
  });
  const response = await uploadRoute(request, {
    params: Promise.resolve({ tenantSlug: o.slug, code: o.code }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function view(o: {
  auth: Headers | null;
  slug: string;
  code: string;
  id: string;
  origin?: string;
}) {
  const extra: Record<string, string> = { 'sec-fetch-site': 'same-origin' };
  if (o.origin) extra.origin = o.origin;
  const request = new Request(`${APP}/${o.slug}/reservas/${o.code}/documentos/${o.id}`, {
    headers: withCookies(o.auth, extra),
  });
  return viewRoute(request, {
    params: Promise.resolve({ tenantSlug: o.slug, code: o.code, id: o.id }),
  });
}

async function documentRows(tenantId: string) {
  const { rows } = await owner.query<{
    id: string;
    guest_id: string;
    storage_key: string;
    sha256: string;
    mime: string;
    size_bytes: number;
    uploaded_by_user_id: string | null;
    consent_version: string;
    deleted_at: Date | null;
    delete_reason: string | null;
  }>('select * from guest_document where tenant_id = $1 order by created_at', [tenantId]);
  return rows;
}

async function auditOf(tenantId: string, action: string) {
  const { rows } = await owner.query<{ metadata: Record<string, unknown> }>(
    `select metadata from audit_log where tenant_id = $1 and action = $2 order by created_at`,
    [tenantId, action],
  );
  return rows.map((r) => r.metadata);
}

function contains(haystack: Uint8Array, needle: Uint8Array): boolean {
  return Buffer.from(haystack).includes(Buffer.from(needle));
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
  vi.restoreAllMocks();
});

afterAll(async () => {
  for (const id of tenants) await deleteTenantAsOwner(owner, id);
  await owner.end();
  await db.$disconnect();
});

describe('upload de documento pelo painel', () => {
  it('JPEG: 200, cifrado no storage, linha com sha256 e audit sem a chave', async () => {
    const h = await hotel('jpeg');
    const r = await reservation(h);
    const bytes = jpeg();

    const res = await upload({
      auth: h.desk,
      slug: h.slug,
      code: r.code,
      guestId: r.guestId,
      bytes,
    });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    const documentId = res.body.documentId as string;

    const [row] = await documentRows(h.tenantId);
    expect(row!.id).toBe(documentId);
    expect(row!.storage_key).toBe(`${h.tenantId}/${documentId}`);
    expect(row!.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(row!.mime).toBe('image/jpeg');
    expect(row!.size_bytes).toBe(bytes.byteLength);
    expect(row!.uploaded_by_user_id).not.toBeNull();
    expect(row!.consent_version).toBe('2026-12-22');

    const stored = storage.objects.get(`${h.tenantId}/${documentId}`)!;
    expect(stored[0]).toBe(0x01);
    expect(contains(stored, bytes.subarray(0, 64))).toBe(false);

    const audits = await auditOf(h.tenantId, 'guest.document_uploaded');
    expect(audits).toEqual([
      {
        documentId,
        guestId: r.guestId,
        kind: 'FRONT',
        mime: 'image/jpeg',
        sizeBytes: bytes.byteLength,
      },
    ]);
    expect(JSON.stringify(audits)).not.toContain(h.tenantId);
  });

  it('recusa tipo errado (415), HEIC (415), arquivo grande (413) e falta de consentimento (400)', async () => {
    const h = await hotel('recusas');
    const r = await reservation(h);
    const base = { auth: h.desk, slug: h.slug, code: r.code, guestId: r.guestId };

    const wrong = await upload({ ...base, bytes: png(), contentType: 'image/jpeg' });
    expect(wrong.status).toBe(415);
    expect(wrong.body.error).toBe('Envie uma foto (JPG, PNG ou WebP) ou um PDF.');

    const heif = await upload({ ...base, bytes: heic(), contentType: 'image/heic' });
    expect(heif.status).toBe(415);

    const big = await upload({ ...base, bytes: jpeg(10 * 1024 * 1024 + 1) });
    expect(big.status).toBe(413);
    expect(big.body.error).toBe('Arquivo grande demais. O limite é 10 MB.');

    const noConsent = await upload({ ...base, bytes: jpeg(), consent: false });
    expect(noConsent.status).toBe(400);
    expect(noConsent.body.error).toBe(
      'Confirme que o hóspede autorizou guardar a foto do documento.',
    );

    expect(await documentRows(h.tenantId)).toEqual([]);
    expect(storage.objects.size).toBe(0);
  });

  it('o 7º documento ativo do hóspede é recusado (409)', async () => {
    const h = await hotel('limite');
    const r = await reservation(h);
    for (let i = 0; i < 6; i++) {
      await owner.query(
        `insert into guest_document
           (id, tenant_id, guest_id, reservation_id, kind, storage_key, mime, size_bytes, sha256, consent_version)
         values (gen_random_uuid(), $1, $2, $3, 'OTHER', null, 'image/jpeg', 10, null, '2026-12-22')`,
        [h.tenantId, r.guestId, r.reservationId],
      );
    }
    const res = await upload({
      auth: h.desk,
      slug: h.slug,
      code: r.code,
      guestId: r.guestId,
      bytes: jpeg(),
    });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('Este hóspede já tem 6 documentos. Apague um para enviar outro.');
    expect(storage.objects.size).toBe(0);
  });

  it('storage fora do ar: 503 com o texto, nenhuma linha e nenhum audit (Review Focus 2)', async () => {
    const h = await hotel('fora');
    const r = await reservation(h);
    const broken: ObjectStorage = {
      put: async () => {
        throw new StorageError('UNAVAILABLE');
      },
      get: async () => null,
      delete: async () => undefined,
      check: async () => undefined,
    };
    setStorageForTests(broken);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const res = await upload({
      auth: h.desk,
      slug: h.slug,
      code: r.code,
      guestId: r.guestId,
      bytes: jpeg(),
    });
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ ok: false, error: STORAGE_COPY });
    expect(await documentRows(h.tenantId)).toEqual([]);
    expect(await auditOf(h.tenantId, 'guest.document_uploaded')).toEqual([]);
    const lines = logged.mock.calls.map((c) => String(c[0]));
    expect(lines).toContain(
      JSON.stringify({
        event: 'documents.storage_unavailable',
        tenantId: h.tenantId,
        code: 'STORAGE_UNAVAILABLE',
      }),
    );
  });

  it('sem storage configurado: 503 "Documentos não disponíveis neste servidor."', async () => {
    const h = await hotel('semstorage');
    const r = await reservation(h);
    setStorageForTests(null);
    const res = await upload({
      auth: h.desk,
      slug: h.slug,
      code: r.code,
      guestId: r.guestId,
      bytes: jpeg(),
    });
    expect(res.status).toBe(503);
    expect(res.body.error).toBe('Documentos não disponíveis neste servidor.');
  });

  it('Limpeza 403, sem sessão 401, outra origem 403, hóspede de outra reserva 404', async () => {
    const h = await hotel('acesso');
    const r = await reservation(h);
    const other = await reservation(h);
    const base = { slug: h.slug, code: r.code, guestId: r.guestId, bytes: jpeg() };

    expect((await upload({ ...base, auth: h.cleaning })).status).toBe(403);
    expect((await upload({ ...base, auth: null })).status).toBe(401);
    expect((await upload({ ...base, auth: h.desk, origin: 'https://evil.example' })).status).toBe(
      403,
    );
    const foreign = await upload({ ...base, auth: h.desk, guestId: other.guestId });
    expect(foreign.status).toBe(404);
    expect(await documentRows(h.tenantId)).toEqual([]);
  });

  it('acompanhante recebe documento; hóspede anonimizado é recusado', async () => {
    const h = await hotel('anon');
    const r = await reservation(h);
    const { guestId: companionId } = await addCompanion(h.desk, h.slug, {
      reservationId: r.reservationId,
      data: {
        name: 'Ana Pereira',
        nationalityCountry: 'BR',
        gender: 'MULHER',
        birthDate: '1990-03-04',
      },
    });
    const ok = await upload({
      auth: h.desk,
      slug: h.slug,
      code: r.code,
      guestId: companionId,
      bytes: png(),
      contentType: 'image/png',
      kind: 'BACK',
    });
    expect(ok.status).toBe(200);

    await owner.query('update guest set anonymized_at = now() where id = $1', [r.guestId]);
    const refused = await upload({
      auth: h.desk,
      slug: h.slug,
      code: r.code,
      guestId: r.guestId,
      bytes: jpeg(),
    });
    expect(refused.status).toBe(409);
    expect((await documentRows(h.tenantId)).length).toBe(1);
  });
});

describe('ver e apagar documento', () => {
  it('imagem: inline com CSP sandbox e os bytes originais; audit do acesso', async () => {
    const h = await hotel('ver');
    const r = await reservation(h);
    const bytes = jpeg();
    const up = await upload({
      auth: h.desk,
      slug: h.slug,
      code: r.code,
      guestId: r.guestId,
      bytes,
    });
    const id = up.body.documentId as string;

    const res = await view({ auth: h.desk, slug: h.slug, code: r.code, id });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/jpeg');
    expect(res.headers.get('content-security-policy')?.startsWith('sandbox')).toBe(true);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-disposition')).toBe('inline; filename="documento"');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
    expect(await auditOf(h.tenantId, 'guest.document_viewed')).toEqual([
      { documentId: id, guestId: r.guestId, kind: 'FRONT' },
    ]);
  });

  it('PDF baixa como anexo', async () => {
    const h = await hotel('pdf');
    const r = await reservation(h);
    const up = await upload({
      auth: h.desk,
      slug: h.slug,
      code: r.code,
      guestId: r.guestId,
      bytes: pdf(),
      contentType: 'application/pdf',
      kind: 'PASSPORT',
    });
    const res = await view({
      auth: h.desk,
      slug: h.slug,
      code: r.code,
      id: up.body.documentId as string,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')?.startsWith('attachment')).toBe(true);
    expect(res.headers.get('content-security-policy')).toBeNull();
  });

  it('o acesso fica registrado mesmo quando a leitura do storage falha', async () => {
    const h = await hotel('vertrava');
    const r = await reservation(h);
    const up = await upload({
      auth: h.desk,
      slug: h.slug,
      code: r.code,
      guestId: r.guestId,
      bytes: jpeg(),
    });
    vi.spyOn(storage, 'get').mockRejectedValue(new StorageError('UNAVAILABLE'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const res = await view({
      auth: h.desk,
      slug: h.slug,
      code: r.code,
      id: up.body.documentId as string,
    });
    expect(res.status).toBe(503);
    expect(await auditOf(h.tenantId, 'guest.document_viewed')).toHaveLength(1);
  });

  it('outro hotel, outra reserva, Limpeza, sem sessão e outra origem não veem', async () => {
    const a = await hotel('isoa');
    const b = await hotel('isob');
    const ra = await reservation(a);
    const ra2 = await reservation(a);
    const rb = await reservation(b);
    const up = await upload({
      auth: a.desk,
      slug: a.slug,
      code: ra.code,
      guestId: ra.guestId,
      bytes: jpeg(),
    });
    const id = up.body.documentId as string;

    expect((await view({ auth: b.desk, slug: b.slug, code: rb.code, id })).status).toBe(404);
    expect((await view({ auth: b.desk, slug: b.slug, code: ra.code, id })).status).toBe(404);
    expect((await view({ auth: a.desk, slug: a.slug, code: ra2.code, id })).status).toBe(404);
    expect((await view({ auth: a.cleaning, slug: a.slug, code: ra.code, id })).status).toBe(403);
    expect((await view({ auth: null, slug: a.slug, code: ra.code, id })).status).toBe(401);
    expect(
      (
        await view({
          auth: a.desk,
          slug: a.slug,
          code: ra.code,
          id,
          origin: 'https://evil.example',
        })
      ).status,
    ).toBe(403);
    expect(await auditOf(a.tenantId, 'guest.document_viewed')).toEqual([]);
  });

  it('apagar: marca MANUAL, audita, some da lista e o GET passa a 404', async () => {
    const h = await hotel('apagar');
    const r = await reservation(h);
    const up = await upload({
      auth: h.desk,
      slug: h.slug,
      code: r.code,
      guestId: r.guestId,
      bytes: jpeg(),
    });
    const id = up.body.documentId as string;

    const listed = await withTenant(h.tenantId, (tx) =>
      listGuestDocuments(tx, h.tenantId, [r.guestId]),
    );
    expect(listed.get(r.guestId)).toEqual([
      expect.objectContaining({ id, kind: 'FRONT', mime: 'image/jpeg' }),
    ]);
    expect(listed.get(r.guestId)![0]!.uploadedBy).not.toBe('guest');

    await expect(
      deleteDocument(h.cleaning, h.slug, { reservationId: r.reservationId, documentId: id }),
    ).rejects.toThrow();
    await deleteDocument(h.desk, h.slug, { reservationId: r.reservationId, documentId: id });

    const [row] = await documentRows(h.tenantId);
    expect(row!.deleted_at).not.toBeNull();
    expect(row!.delete_reason).toBe('MANUAL');
    expect(await auditOf(h.tenantId, 'guest.document_deleted')).toEqual([
      { documentId: id, guestId: r.guestId, kind: 'FRONT' },
    ]);
    const after = await withTenant(h.tenantId, (tx) =>
      listGuestDocuments(tx, h.tenantId, [r.guestId]),
    );
    expect(after.get(r.guestId)).toEqual([]);
    expect((await view({ auth: h.desk, slug: h.slug, code: r.code, id })).status).toBe(404);
  });
});
