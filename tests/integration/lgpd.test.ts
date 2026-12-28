import { randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

let requestHeaders = new Headers();
vi.mock('next/headers', () => ({ headers: async () => requestHeaders }));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));

import { anonymizeGuestsAction } from '@/app/(app)/[tenantSlug]/reservas/[code]/dados/actions';
import { GET as exportRoute } from '@/app/(app)/[tenantSlug]/reservas/[code]/dados/route';
import PrintPage from '@/app/(app)/[tenantSlug]/reservas/[code]/dados/imprimir/page';
import { getPublicReservationStatus } from '@/modules/booking/public-reservation-view';
import { loadKpiDataset } from '@/modules/dashboard/load';
import { saveFicha } from '@/modules/guests/ficha';
import {
  ANONYMIZED_NAME,
  ConfirmNameError,
  anonymizeGuests,
  exportGuests,
  relatedGuests,
} from '@/modules/guests/lgpd';
import { createRoomType } from '@/modules/inventory/inventory';
import { addFolioItem, voidFolioItem } from '@/modules/reservations/charges';
import { createDeskReservation } from '@/modules/reservations/desk';
import { recordDeskPayment } from '@/modules/reservations/payments';
import { writeSensitive } from '@/modules/guests/sensitive';
import { InvalidTransitionError } from '@/modules/reservations/shared';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { ForbiddenError, NotFoundError } from '@/server/auth/errors';
import { db } from '@/server/db/client';
import type { OwnerQuery } from '@/server/db/owner';
import { withTenant } from '@/server/db/tenant';
import { MemoryStorage } from '@/server/storage/memory-storage';
import { runDocumentsPurge } from '@/worker/jobs/documents-purge';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner, deleteTenantAsOwner } from '../setup/factories';

process.env.PAYMENTS_ENCRYPTION_KEY = randomBytes(32).toString('base64');
// `forbidden()` do Next só funciona com `experimental.authInterrupts` (ligado no next.config).
process.env.__NEXT_EXPERIMENTAL_AUTH_INTERRUPTS = 'true';

const PASSWORD = 'senha-super-segura';
const NOW = new Date('2034-03-01T15:00:00Z');
const CPF = '52998224725';
const DOC = 'MG1234567';
const PHONE = '+5511987654321';
const EMAIL = 'ana.lima@example.com';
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

async function hotel(tag: string): Promise<Hotel> {
  const suffix = `lgpd-${tag}-${randomUUID().slice(0, 6)}`;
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
    name: 'Standard',
    baseOccupancy: 2,
    maxOccupancy: 3,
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

interface Made {
  reservationId: string;
  code: string;
  guestId: string;
}

/** Reserva confirmada (2034-02-10 a 2034-02-12); `status` troca depois, direto no banco. */
async function reservation(
  h: Hotel,
  guest: { name: string; phone?: string; email?: string; notes?: string },
  status?: string,
): Promise<Made> {
  const roomId = (await createRoomAsOwner(owner, h.tenantId, h.roomTypeId)).id;
  const r = await createDeskReservation(h.headers, h.slug, {
    guest,
    stays: [
      {
        roomId,
        ratePlanId: h.ratePlanId,
        checkIn: '2034-02-10',
        checkOut: '2034-02-12',
        adults: 1,
      },
    ],
  });
  if (status) await setStatus(r.reservationId, status);
  const { rows } = await owner.query<{ guest_id: string }>(
    'select guest_id from reservation where id = $1',
    [r.reservationId],
  );
  return { reservationId: r.reservationId, code: r.code, guestId: rows[0]!.guest_id };
}

async function setStatus(reservationId: string, status: string) {
  await owner.query('update reservation set status = $2 where id = $1', [reservationId, status]);
}

/** Reserva com ficha completa, consumos (um estornado), pagamento do MP e pré-check-in. */
async function fullReservation(h: Hotel, status = 'CHECKED_OUT'): Promise<Made> {
  const r = await reservation(h, {
    name: 'Ana Lima',
    phone: PHONE,
    email: EMAIL,
    notes: 'Alérgica',
  });
  await saveFicha(h.desk, h.slug, {
    reservationId: r.reservationId,
    guestId: r.guestId,
    data: {
      name: 'Ana Lima',
      phone: PHONE,
      email: EMAIL,
      nationalityCountry: 'BR',
      residenceCountry: 'BR',
      gender: 'MULHER',
      birthDate: '1990-05-04',
      cpf: CPF,
      documentType: 'RG',
      documentNumber: DOC,
      zipCode: '01310-100',
      street: 'Avenida Paulista',
      number: '1000',
      district: 'Bela Vista',
      cityCode: '3550308',
      cityName: 'São Paulo',
      state: 'SP',
      travelReason: 'LAZER_FERIAS',
      transportMode: 'AVIAO',
    },
  });
  await addFolioItem(h.desk, h.slug, {
    reservationId: r.reservationId,
    description: 'Água mineral',
    quantity: 2,
    unitPrice: 800,
  });
  const voided = await addFolioItem(h.desk, h.slug, {
    reservationId: r.reservationId,
    description: 'Cerveja lançada por engano',
    quantity: 1,
    unitPrice: 1500,
  });
  await voidFolioItem(h.desk, h.slug, { itemId: voided.itemId, reason: 'Lançado errado' });
  const { paymentId } = await recordDeskPayment(
    h.headers,
    h.slug,
    { reservationId: r.reservationId, method: 'CASH', kind: 'BALANCE', amount: 51600 },
    { now: () => NOW },
  );
  // Como se tivesse vindo do provedor: esses dados não saem no export.
  await owner.query(
    `update payment set provider_payment_id = 'mp-secreto-123', qr_code = 'qr-secreto'
      where id = $1`,
    [paymentId],
  );
  await owner.query(
    `insert into pre_checkin (id, tenant_id, reservation_id, token_hash, expires_at, created_at)
     values (gen_random_uuid(), $1, $2, $3, now() + interval '1 day', now())`,
    [h.tenantId, r.reservationId, randomBytes(32).toString('hex')],
  );
  await setStatus(r.reservationId, status);
  return r;
}

async function guestRow(id: string) {
  const { rows } = await owner.query('select * from guest where id = $1', [id]);
  return rows[0] as Record<string, unknown>;
}

async function moneyRows(reservationId: string) {
  const { rows: res } = await owner.query(
    'select total, deposit_amount, status, pending_balance from reservation where id = $1',
    [reservationId],
  );
  const { rows: payments } = await owner.query(
    `select id, kind, method, amount, status, approved_at, provider_payment_id
       from payment where reservation_id = $1 order by id`,
    [reservationId],
  );
  const { rows: items } = await owner.query(
    `select id, description, amount, voided_at from folio_item where reservation_id = $1 order by id`,
    [reservationId],
  );
  const { rows: stays } = await owner.query(
    'select id, total, price_breakdown from stay where reservation_id = $1 order by id',
    [reservationId],
  );
  return { res, payments, items, stays };
}

async function auditOf(tenantId: string, action: string) {
  const { rows } = await owner.query<{ metadata: unknown; entity_id: string }>(
    `select metadata, entity_id from audit_log where tenant_id = $1 and action = $2`,
    [tenantId, action],
  );
  return rows;
}

function expectNoPersonalData(value: unknown) {
  const text = JSON.stringify(value);
  for (const secret of ['Ana', 'Lima', EMAIL, PHONE, '987654321', CPF, DOC]) {
    expect(text).not.toContain(secret);
  }
}

/** redirect()/forbidden()/notFound() do Next lançam um erro com `digest`. */
async function digestOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    return (error as { digest?: string }).digest ?? String(error);
  }
  return 'não lançou';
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

describe('relatedGuests', () => {
  it('acha outras reservas pelo mesmo e-mail (sem caixa) ou telefone; nunca de outro hotel', async () => {
    const h = await hotel('rel');
    const other = await hotel('rel-b');
    const a = await reservation(h, { name: 'Ana Lima', phone: PHONE, email: EMAIL });
    const byEmail = await reservation(
      h,
      { name: 'Ana L.', email: 'ANA.Lima@Example.com' },
      'CHECKED_OUT',
    );
    const byPhone = await reservation(h, { name: 'Ana', phone: PHONE });
    await reservation(h, { name: 'Bruno', phone: '+5511912345678', email: 'bruno@example.com' });
    await reservation(other, { name: 'Ana Lima', phone: PHONE, email: EMAIL });

    const found = await relatedGuests(h.headers, h.slug, a.reservationId);
    expect(found.map((f) => f.guestId).sort()).toEqual([byEmail.guestId, byPhone.guestId].sort());
    const row = found.find((f) => f.guestId === byEmail.guestId)!;
    expect(row).toEqual({
      guestId: byEmail.guestId,
      relation: 'CONTACT',
      name: null,
      reservationCode: byEmail.code,
      checkIn: '2034-02-10',
      status: 'CHECKED_OUT',
      activeCodes: [],
    });
  });

  it('e-mail com _ ou % é comparado ao pé da letra (sem curinga)', async () => {
    const h = await hotel('rel-like');
    const a = await reservation(h, { name: 'John Doe', email: 'john_doe@x.com' });
    await reservation(h, { name: 'Outro', email: 'johnXdoe@x.com' });
    const same = await reservation(h, { name: 'John', email: 'JOHN_DOE@X.COM' });
    // `%` não passa pelo formulário, mas pode estar gravado: entra direto no banco.
    const pct = await reservation(h, { name: 'Pct', email: 'pct@x.com' });
    await owner.query(`update guest set email = 'a%b@x.com' where id = $1`, [pct.guestId]);
    await reservation(h, { name: 'Outro 2', email: 'aZZb@x.com' });
    const found = await relatedGuests(h.headers, h.slug, a.reservationId);
    expect(found.map((f) => f.guestId)).toEqual([same.guestId]);
    expect(await relatedGuests(h.headers, h.slug, pct.reservationId)).toEqual([]);
  });

  it('sem e-mail nem telefone, não há ninguém parecido', async () => {
    const h = await hotel('rel-none');
    const a = await reservation(h, { name: 'Ana Lima' });
    await reservation(h, { name: 'Ana Lima' });
    expect(await relatedGuests(h.headers, h.slug, a.reservationId)).toEqual([]);
  });

  it('a recepção e a limpeza não veem', async () => {
    const h = await hotel('rel-perm');
    const a = await reservation(h, { name: 'Ana Lima', email: EMAIL });
    await expect(relatedGuests(h.desk, h.slug, a.reservationId)).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    await expect(relatedGuests(h.cleaning, h.slug, a.reservationId)).rejects.toBeInstanceOf(
      ForbiddenError,
    );
  });
});

describe('exportGuests', () => {
  it('traz CPF e documento decifrados, consumos sem os estornados e pagamentos sem provedor', async () => {
    const h = await hotel('exp');
    const r = await fullReservation(h);
    await owner.query(
      `update reservation set notes = 'Chega tarde, quarto silencioso' where id = $1`,
      [r.reservationId],
    );
    const out = await exportGuests(h.headers, h.slug, [r.guestId], NOW);

    expect(out.exportedAt).toBe(NOW.toISOString());
    expect(out.guests).toHaveLength(1);
    const g = out.guests[0]!;
    expect(g.personal).toMatchObject({
      name: 'Ana Lima',
      email: EMAIL,
      phone: PHONE,
      notes: 'Alérgica',
      cpf: CPF,
      documentType: 'RG',
      documentNumber: DOC,
      birthDate: '1990-05-04',
      cityName: 'São Paulo',
    });
    expect(g.reservations).toHaveLength(1);
    const res = g.reservations[0]!;
    expect(res.code).toBe(r.code);
    expect(res.status).toBe('CHECKED_OUT');
    expect(res.notes).toBe('Chega tarde, quarto silencioso');
    expect(res.stays).toEqual([
      expect.objectContaining({ checkIn: '2034-02-10', checkOut: '2034-02-12' }),
    ]);
    expect(res.charges).toEqual([
      expect.objectContaining({ description: 'Água mineral', quantity: 2, amount: 1600 }),
    ]);
    expect(res.payments).toEqual([
      {
        kind: 'BALANCE',
        method: 'CASH',
        amount: 51600,
        status: 'APPROVED',
        approvedAt: NOW.toISOString(),
      },
    ]);

    const text = JSON.stringify(out);
    expect(text).not.toContain('providerPaymentId');
    expect(text).not.toContain('mp-secreto-123');
    expect(text).not.toContain('qr-secreto');
    expect(text).not.toContain('Cerveja');
    const sealed = await guestRow(r.guestId);
    expect(text).not.toContain(sealed.cpf_enc as string);
    expect(text).not.toContain(sealed.document_number_enc as string);
    expect(text).not.toMatch(/token/i);

    const audit = await auditOf(h.tenantId, 'guest.exported');
    expect(audit).toHaveLength(1);
    expect(audit[0]!.metadata).toEqual({ guests: 1, reservations: 1, format: 'json' });
    expectNoPersonalData(audit);
  });

  it('a recepção não exporta (ForbiddenError) e nada é auditado', async () => {
    const h = await hotel('exp-perm');
    const r = await reservation(h, { name: 'Ana Lima' });
    await expect(exportGuests(h.desk, h.slug, [r.guestId], NOW)).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    await expect(exportGuests(h.cleaning, h.slug, [r.guestId], NOW)).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    expect(await auditOf(h.tenantId, 'guest.exported')).toHaveLength(0);
  });

  it('hóspede de outro hotel na lista → NotFoundError, nada sai', async () => {
    const h = await hotel('exp-x');
    const other = await hotel('exp-x-b');
    const mine = await reservation(h, { name: 'Ana Lima' });
    const theirs = await reservation(other, { name: 'Carla Dias' });
    await expect(
      exportGuests(h.headers, h.slug, [mine.guestId, theirs.guestId], NOW),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(await auditOf(h.tenantId, 'guest.exported')).toHaveLength(0);
  });
});

describe('anonymizeGuests', () => {
  it('outra reserva marcada ainda CONFIRMED → recusa tudo, nada muda', async () => {
    const h = await hotel('anon-active');
    const done = await fullReservation(h, 'CHECKED_OUT');
    const upcoming = await reservation(h, { name: 'Ana Lima', email: EMAIL }, 'CONFIRMED');
    const before = [await guestRow(done.guestId), await guestRow(upcoming.guestId)];

    await expect(
      anonymizeGuests(
        h.headers,
        h.slug,
        {
          reservationId: done.reservationId,
          guestIds: [upcoming.guestId],
          confirmName: 'Ana Lima',
        },
        NOW,
      ),
    ).rejects.toBeInstanceOf(InvalidTransitionError);

    expect([await guestRow(done.guestId), await guestRow(upcoming.guestId)]).toEqual(before);
    const { rows } = await owner.query('select 1 from pre_checkin where reservation_id = $1', [
      done.reservationId,
    ]);
    expect(rows).toHaveLength(1);
    expect(await auditOf(h.tenantId, 'guest.anonymized')).toHaveLength(0);
  });

  it.each(['PENDING', 'CHECKED_IN'])('reserva da própria ficha %s → recusa', async (status) => {
    const h = await hotel(`anon-${status.toLowerCase().replace('_', '-')}`);
    const r = await reservation(h, { name: 'Ana Lima' }, status);
    await expect(
      anonymizeGuests(
        h.headers,
        h.slug,
        { reservationId: r.reservationId, guestIds: [], confirmName: 'Ana Lima' },
        NOW,
      ),
    ).rejects.toBeInstanceOf(InvalidTransitionError);
    expect((await guestRow(r.guestId)).anonymized_at).toBeNull();
  });

  it('nome digitado diferente → recusa; sem caixa e com espaços nas pontas vale', async () => {
    const h = await hotel('anon-name');
    const r = await reservation(h, { name: 'Ana Lima' }, 'CHECKED_OUT');
    await expect(
      anonymizeGuests(
        h.headers,
        h.slug,
        { reservationId: r.reservationId, guestIds: [], confirmName: 'Ana Souza' },
        NOW,
      ),
    ).rejects.toBeInstanceOf(ConfirmNameError);
    expect((await guestRow(r.guestId)).anonymized_at).toBeNull();
    await anonymizeGuests(
      h.headers,
      h.slug,
      { reservationId: r.reservationId, guestIds: [], confirmName: '  ana LIMA ' },
      NOW,
    );
    expect((await guestRow(r.guestId)).anonymized_at).not.toBeNull();
  });

  it('a recepção não anonimiza (ForbiddenError)', async () => {
    const h = await hotel('anon-perm');
    const r = await reservation(h, { name: 'Ana Lima' }, 'CHECKED_OUT');
    await expect(
      anonymizeGuests(
        h.desk,
        h.slug,
        { reservationId: r.reservationId, guestIds: [], confirmName: 'Ana Lima' },
        NOW,
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect((await guestRow(r.guestId)).anonymized_at).toBeNull();
  });

  it('hóspede de outro hotel na lista → NotFoundError, nada muda', async () => {
    const h = await hotel('anon-x');
    const other = await hotel('anon-x-b');
    const mine = await reservation(h, { name: 'Ana Lima' }, 'CHECKED_OUT');
    const theirs = await reservation(other, { name: 'Ana Lima' }, 'CHECKED_OUT');
    await expect(
      anonymizeGuests(
        h.headers,
        h.slug,
        { reservationId: mine.reservationId, guestIds: [theirs.guestId], confirmName: 'Ana Lima' },
        NOW,
      ),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect((await guestRow(mine.guestId)).anonymized_at).toBeNull();
    expect((await guestRow(theirs.guestId)).anonymized_at).toBeNull();
  });

  it('apaga os dados pessoais dos marcados; dinheiro, reservas e indicadores ficam iguais', async () => {
    const h = await hotel('anon-ok');
    const main = await fullReservation(h, 'CHECKED_OUT');
    const related = await reservation(h, { name: 'Ana', phone: PHONE }, 'CANCELLED');
    const untouched = await reservation(h, { name: 'Ana Lima', email: EMAIL }, 'CHECKED_OUT');
    const period = { from: '2034-02-01', to: '2034-03-01' };
    const oldToken = randomBytes(32).toString('base64url');
    await owner.query(
      `update reservation set notes = 'Chega tarde', public_token = $2 where id = $1`,
      [main.reservationId, oldToken],
    );
    const publicIp = `10.88.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;
    expect(await getPublicReservationStatus(h.slug, oldToken, publicIp)).not.toBeNull();
    const kpisBefore = await loadKpiDataset(h.headers, h.slug, period, NOW);
    const moneyBefore = await moneyRows(main.reservationId);

    const result = await anonymizeGuests(
      h.headers,
      h.slug,
      {
        reservationId: main.reservationId,
        guestIds: [related.guestId, main.guestId],
        confirmName: 'Ana Lima',
      },
      NOW,
    );
    expect(result).toEqual({ guests: 2 });

    for (const id of [main.guestId, related.guestId]) {
      const g = await guestRow(id);
      expect(g.name).toBe(ANONYMIZED_NAME);
      expect((g.anonymized_at as Date).toISOString()).toBe(NOW.toISOString());
      for (const column of [
        'phone',
        'email',
        'notes',
        'cpf_enc',
        'social_name',
        'nationality_type',
        'nationality_country',
        'residence_country',
        'gender',
        'birth_date',
        'document_type',
        'document_number_enc',
        'zip_code',
        'street',
        'number',
        'complement',
        'district',
        'city_code',
        'city_name',
        'state',
        'guardian_document_enc',
      ]) {
        expect(g[column], column).toBeNull();
      }
    }
    expect((await guestRow(untouched.guestId)).name).toBe('Ana Lima');

    const { rows: fnrh } = await owner.query(
      'select travel_reason, transport_mode, notes, public_token from reservation where id = $1',
      [main.reservationId],
    );
    expect(fnrh[0]).toEqual({
      travel_reason: null,
      transport_mode: null,
      notes: null,
      public_token: null,
    });
    expect(await getPublicReservationStatus(h.slug, oldToken, publicIp)).toBeNull();
    const { rows: pre } = await owner.query('select 1 from pre_checkin where reservation_id = $1', [
      main.reservationId,
    ]);
    expect(pre).toHaveLength(0);

    expect(await moneyRows(main.reservationId)).toEqual(moneyBefore);
    expect(await loadKpiDataset(h.headers, h.slug, period, NOW)).toEqual(kpisBefore);

    const audit = await auditOf(h.tenantId, 'guest.anonymized');
    expect(audit).toHaveLength(1);
    expect(audit[0]!.metadata).toEqual({
      guests: 2,
      reservations: 2,
      preCheckins: 1,
      documents: 0,
      // A confirmação por e-mail que a reserva de balcão enfileirou.
      messages: 1,
      reason: 'MANUAL',
    });
    expectNoPersonalData(audit);

    // De novo: o hóspede da reserva já foi anonimizado.
    await expect(
      anonymizeGuests(
        h.headers,
        h.slug,
        { reservationId: main.reservationId, guestIds: [], confirmName: ANONYMIZED_NAME },
        NOW,
      ),
    ).rejects.toThrow(/anonimizad/);
  });
});

describe('rota do JSON (dados/route.ts)', () => {
  const call = (h: Hotel, code: string, query = '') =>
    exportRoute(
      new Request(`http://localhost/${h.slug}/reservas/${code}/dados${query}`, {
        headers: requestHeaders,
      }),
      { params: Promise.resolve({ tenantSlug: h.slug, code }) },
    );

  it('sem sessão → volta para o login, sem dados', async () => {
    const h = await hotel('route-anon');
    const r = await fullReservation(h);
    requestHeaders = new Headers();
    const res = await call(h, r.code);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toMatch(/^\/entrar\?next=/);
    expectNoPersonalData(await res.text());
  });

  it('sem guests.export_delete → 403 sem corpo com dados', async () => {
    const h = await hotel('route-perm');
    const r = await fullReservation(h);
    for (const headers of [h.desk, h.cleaning]) {
      requestHeaders = headers;
      const res = await call(h, r.code);
      expect(res.status).toBe(403);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expectNoPersonalData(await res.text());
    }
    expect(await auditOf(h.tenantId, 'guest.exported')).toHaveLength(0);
  });

  it('dono baixa o JSON como anexo, sem cache, com os marcados', async () => {
    const h = await hotel('route-ok');
    const r = await fullReservation(h);
    const related = await reservation(h, { name: 'Ana', email: EMAIL }, 'CANCELLED');
    requestHeaders = h.headers;
    const res = await call(h, r.code.toLowerCase(), `?guest=${related.guestId}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toMatch(/^attachment; filename="/);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = (await res.json()) as { guests: { personal: { cpf: string | null } }[] };
    expect(body.guests).toHaveLength(2);
    expect(body.guests.map((g) => g.personal.cpf)).toContain(CPF);
  });

  it('código desconhecido ou hóspede de outro hotel → 404', async () => {
    const h = await hotel('route-404');
    const other = await hotel('route-404-b');
    const r = await fullReservation(h);
    const theirs = await reservation(other, { name: 'Carla' });
    requestHeaders = h.headers;
    expect((await call(h, 'ZZZZZZ')).status).toBe(404);
    const res = await call(h, r.code, `?guest=${theirs.guestId}`);
    expect(res.status).toBe(404);
    expectNoPersonalData(await res.text());
  });
});

describe('versão para imprimir (dados/imprimir/page.tsx)', () => {
  const render = (h: Hotel, code: string) =>
    PrintPage({
      params: Promise.resolve({ tenantSlug: h.slug, code }),
      searchParams: Promise.resolve({}),
    } as Parameters<typeof PrintPage>[0]);

  it('recusa sem a permissão e sem sessão', async () => {
    const h = await hotel('print');
    const r = await fullReservation(h);
    requestHeaders = h.desk;
    expect(await digestOf(() => render(h, r.code))).toBe('NEXT_HTTP_ERROR_FALLBACK;403');
    requestHeaders = new Headers();
    expect(await digestOf(() => render(h, r.code))).toMatch(/^NEXT_REDIRECT;.*;\/entrar\?next=/);
    expect(await auditOf(h.tenantId, 'guest.exported')).toHaveLength(0);
  });

  it('o dono vê a página e a exportação fica auditada', async () => {
    const h = await hotel('print-ok');
    const r = await fullReservation(h);
    requestHeaders = h.headers;
    expect(await render(h, r.code)).toBeTruthy();
    const audit = await auditOf(h.tenantId, 'guest.exported');
    expect(audit.map((a) => a.metadata)).toEqual([{ guests: 1, reservations: 1, format: 'print' }]);
  });
});

describe('anonymizeGuestsAction', () => {
  function form(reservationId: string, confirmName: string, guestIds: string[] = []) {
    const f = new FormData();
    f.set('reservationId', reservationId);
    f.set('confirmName', confirmName);
    for (const id of guestIds) f.append('guestId', id);
    return f;
  }

  it('nome errado vira erro no campo; reserva ativa explica; certo apaga', async () => {
    const h = await hotel('action');
    const r = await reservation(h, { name: 'Ana Lima', email: EMAIL }, 'CHECKED_OUT');
    const active = await reservation(h, { name: 'Ana Lima', email: EMAIL }, 'CONFIRMED');
    requestHeaders = h.headers;

    const wrong = await anonymizeGuestsAction(h.slug, null, form(r.reservationId, 'Ana'));
    expect(wrong).toMatchObject({ ok: false, fieldErrors: { confirmName: expect.any(String) } });

    const blocked = await anonymizeGuestsAction(
      h.slug,
      null,
      form(r.reservationId, 'Ana Lima', [active.guestId]),
    );
    expect(blocked).toMatchObject({ ok: false });
    expect((blocked as { error: string }).error).toContain(active.code);

    const ok = await anonymizeGuestsAction(h.slug, null, form(r.reservationId, 'ana lima'));
    expect(ok).toMatchObject({ ok: true });
    expect((await guestRow(r.guestId)).name).toBe(ANONYMIZED_NAME);
    expect((await guestRow(active.guestId)).name).toBe('Ana Lima');
  });
});

// Fase 5B §5.2.1 e §5.6: acompanhantes, dados sensíveis e fotos de documento na LGPD.

/** Descoberta restrita aos hotéis do teste (os outros arquivos rodam no mesmo banco). */
function only(...tenantIds: string[]): OwnerQuery {
  return {
    async query<R extends Record<string, unknown>>() {
      return { rows: tenantIds.map((id) => ({ id })) as unknown as R[] };
    },
  };
}

/** Acompanhante só em `reservation_guest` (como o balcão ou o pré-check-in gravam). */
async function companion(h: Hotel, reservationId: string, name: string): Promise<string> {
  const { rows } = await owner.query<{ id: string }>(
    `insert into guest (id, tenant_id, name, created_at)
     values (gen_random_uuid(), $1, $2, now()) returning id`,
    [h.tenantId, name],
  );
  const guestId = rows[0]!.id;
  await owner.query(
    `insert into reservation_guest (id, tenant_id, reservation_id, guest_id, is_primary, position, created_at)
     values (gen_random_uuid(), $1, $2, $3, false, 1, now())`,
    [h.tenantId, reservationId, guestId],
  );
  return guestId;
}

/** Foto de documento gravada direto no banco e no storage em memória. */
async function doc(
  storage: MemoryStorage,
  h: Hotel,
  reservationId: string,
  opts: { guestId?: string; preCheckinId?: string } = {},
): Promise<{ id: string; key: string }> {
  const id = randomUUID();
  const key = `${h.tenantId}/${id}`;
  await owner.query(
    `insert into guest_document
       (id, tenant_id, guest_id, reservation_id, pre_checkin_id, slot, upload_token_prefix, kind,
        storage_key, mime, size_bytes, sha256, consent_version, created_at)
     values ($1, $2, $3, $4, $5, $6, $7, 'FRONT', $8, 'image/jpeg', 3, $9, '2026-12-22', now())`,
    [
      id,
      h.tenantId,
      opts.guestId ?? null,
      reservationId,
      opts.preCheckinId ?? null,
      opts.guestId ? null : 0,
      opts.guestId ? null : 'a'.repeat(16),
      key,
      'f'.repeat(64),
    ],
  );
  await storage.put(key, new Uint8Array([1, 2, 3]));
  return { id, key };
}

async function docRows(ids: string[]) {
  const { rows } = await owner.query<{
    id: string;
    deleted_at: Date | null;
    delete_reason: string | null;
    purged_at: Date | null;
    storage_key: string | null;
    sha256: string | null;
  }>(
    `select id, deleted_at, delete_reason, purged_at, storage_key, sha256
       from guest_document where id = any($1::uuid[]) order by id`,
    [ids],
  );
  return rows;
}

async function preCheckinOf(reservationId: string): Promise<string> {
  const { rows } = await owner.query<{ id: string }>(
    'select id from pre_checkin where reservation_id = $1',
    [reservationId],
  );
  return rows[0]!.id;
}

describe('LGPD com documentos, dados sensíveis e acompanhantes (Fase 5B)', () => {
  it('exporta documentos só como registro e os dados sensíveis (auditados); anonimizar marca tudo e o expurgo apaga os arquivos', async () => {
    const h = await hotel('docs');
    const storage = new MemoryStorage();
    const r = await fullReservation(h);
    expect((await guestRow(r.guestId)).cpf_lookup).not.toBeNull();
    await withTenant(h.tenantId, (tx) =>
      writeSensitive(
        tx,
        h.tenantId,
        r.guestId,
        { race: 'PARDA', disability: 'NAO', disabilityType: null },
        { source: 'DESK', consentedBy: 'DESK', now: NOW },
      ),
    );
    const front = await doc(storage, h, r.reservationId, { guestId: r.guestId });
    const back = await doc(storage, h, r.reservationId, { guestId: r.guestId });
    const loose = await doc(storage, h, r.reservationId, {
      preCheckinId: await preCheckinOf(r.reservationId),
    });

    const out = await exportGuests(h.headers, h.slug, [r.guestId], NOW);
    const g = out.guests[0]!;
    expect(g.documents).toHaveLength(2);
    expect(g.documents[0]).toEqual({
      kind: 'FRONT',
      mime: 'image/jpeg',
      sizeBytes: 3,
      sha256: 'f'.repeat(64),
      createdAt: expect.any(String),
      deletedAt: null,
    });
    expect(g.sensitive).toMatchObject({
      race: 'PARDA',
      disability: 'NAO',
      disabilityType: null,
      consentedBy: 'DESK',
    });
    const text = JSON.stringify(out);
    expect(text).not.toContain(front.key);
    expect(text).not.toContain('storageKey');
    const viewed = await auditOf(h.tenantId, 'guest.sensitive_viewed');
    expect(viewed).toEqual([
      { metadata: { guestId: r.guestId, reason: 'EXPORT' }, entity_id: r.guestId },
    ]);

    await anonymizeGuests(
      h.headers,
      h.slug,
      { reservationId: r.reservationId, guestIds: [], confirmName: 'Ana Lima' },
      NOW,
    );
    const ids = [front.id, back.id, loose.id];
    const marked = await docRows(ids);
    expect(marked.map((d) => d.delete_reason)).toEqual(['ANONYMIZED', 'ANONYMIZED', 'ANONYMIZED']);
    expect(marked.every((d) => d.deleted_at && !d.purged_at)).toBe(true);
    const { rows: sensitive } = await owner.query(
      'select 1 from guest_sensitive where guest_id = $1',
      [r.guestId],
    );
    expect(sensitive).toHaveLength(0);
    expect((await guestRow(r.guestId)).cpf_lookup).toBeNull();
    const audit = await auditOf(h.tenantId, 'guest.anonymized');
    expect(audit[0]!.metadata).toMatchObject({ documents: 3, reason: 'MANUAL' });

    const result = await runDocumentsPurge({ now: () => NOW, storage }, only(h.tenantId));
    expect(result.purged).toBe(3);
    expect(storage.objects.size).toBe(0);
    const purged = await docRows(ids);
    expect(purged.every((d) => d.purged_at && !d.storage_key && !d.sha256)).toBe(true);
  });

  it('acompanhante (só em reservation_guest) de reserva CHECKED_IN → recusa a anonimização, nada muda', async () => {
    const h = await hotel('comp-active');
    const main = await reservation(h, { name: 'Ana Lima' }, 'CHECKED_OUT');
    const other = await reservation(h, { name: 'Bruno Costa' }, 'CHECKED_IN');
    const carla = await companion(h, other.reservationId, 'Carla Dias');

    const error = await anonymizeGuests(
      h.headers,
      h.slug,
      { reservationId: main.reservationId, guestIds: [carla], confirmName: 'Ana Lima' },
      NOW,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidTransitionError);
    expect((error as Error).message).toContain(other.code);
    expect((await guestRow(carla)).name).toBe('Carla Dias');
    expect((await guestRow(main.guestId)).name).toBe('Ana Lima');
    expect(await auditOf(h.tenantId, 'guest.anonymized')).toHaveLength(0);
  });

  it('anonimizar um acompanhante de reserva encerrada marca a foto solta daquela reserva e conta a reserva', async () => {
    const h = await hotel('comp-done');
    const storage = new MemoryStorage();
    const main = await reservation(h, { name: 'Ana Lima' }, 'CHECKED_OUT');
    const other = await reservation(h, { name: 'Bruno Costa' }, 'CHECKED_OUT');
    const carla = await companion(h, other.reservationId, 'Carla Dias');
    const { rows } = await owner.query<{ id: string }>(
      `insert into pre_checkin (id, tenant_id, reservation_id, token_hash, expires_at, created_at)
       values (gen_random_uuid(), $1, $2, $3, now() + interval '1 day', now()) returning id`,
      [h.tenantId, other.reservationId, randomBytes(32).toString('hex')],
    );
    const loose = await doc(storage, h, other.reservationId, { preCheckinId: rows[0]!.id });

    await anonymizeGuests(
      h.headers,
      h.slug,
      { reservationId: main.reservationId, guestIds: [carla], confirmName: 'Ana Lima' },
      NOW,
    );
    expect((await docRows([loose.id]))[0]!.delete_reason).toBe('ANONYMIZED');
    expect((await guestRow(carla)).name).toBe(ANONYMIZED_NAME);
    expect((await guestRow(other.guestId)).name).toBe('Bruno Costa');
    const audit = await auditOf(h.tenantId, 'guest.anonymized');
    expect(audit[0]!.metadata).toMatchObject({ guests: 2, reservations: 2, documents: 1 });
  });

  it('relatedGuests do principal lista o acompanhante da reserva, com o nome', async () => {
    const h = await hotel('comp-rel');
    const main = await reservation(h, { name: 'Ana Lima' }, 'CONFIRMED');
    const carla = await companion(h, main.reservationId, 'Carla Dias');

    const found = await relatedGuests(h.headers, h.slug, main.reservationId);
    expect(found).toEqual([
      {
        guestId: carla,
        relation: 'COMPANION',
        name: 'Carla Dias',
        reservationCode: main.code,
        checkIn: '2034-02-10',
        status: 'CONFIRMED',
        activeCodes: [main.code],
      },
    ]);
  });

  it('relatedGuests diz as reservas ativas do acompanhante, mesmo as de outra reserva', async () => {
    const h = await hotel('comp-rel-active');
    const main = await reservation(h, { name: 'Ana Lima' }, 'CHECKED_OUT');
    const carla = await companion(h, main.reservationId, 'Carla Dias');
    const other = await reservation(h, { name: 'Bruno Costa' }, 'CHECKED_IN');
    await owner.query(
      `insert into reservation_guest (id, tenant_id, reservation_id, guest_id, is_primary, position, created_at)
       values (gen_random_uuid(), $1, $2, $3, false, 1, now())`,
      [h.tenantId, other.reservationId, carla],
    );

    const found = await relatedGuests(h.headers, h.slug, main.reservationId);
    const row = found.find((f) => f.guestId === carla)!;
    expect(row).toMatchObject({
      relation: 'COMPANION',
      reservationCode: main.code,
      status: 'CHECKED_OUT',
      activeCodes: [other.code],
    });
  });
  it('mensagens: o export traz aviso, canal, status, datas e toLast4 (sem telefone); anonimizar limpa e cancela a fila', async () => {
    const h = await hotel('msgs');
    const r = await fullReservation(h);
    const optInAt = new Date('2034-02-01T12:00:00.000Z');
    const optOutAt = new Date('2034-02-20T12:00:00.000Z');
    await owner.query(
      `update guest set whatsapp_opt_in_at = $2, whatsapp_opt_in_version = '2026-12-22',
              whatsapp_opt_in_source = 'DESK', whatsapp_opt_out_at = $3
        where id = $1`,
      [r.guestId, optInAt, optOutAt],
    );
    // Só as linhas deste teste (a reserva de balcão já enfileirou a confirmação por e-mail).
    await owner.query('delete from message_log where reservation_id = $1', [r.reservationId]);
    const lookup = 'l'.repeat(64);
    const LATER = new Date(NOW.getTime() + 1000);
    const insert = async (
      status: string,
      template: string,
      extra: { createdAt?: Date; sentAt?: Date } = {},
    ) => {
      const { rows } = await owner.query<{ id: string }>(
        `insert into message_log
           (id, tenant_id, reservation_id, guest_id, channel, template, status, idempotency_key,
            params_enc, to_lookup, to_last4, created_at, sent_at)
         values (gen_random_uuid(), $1, $2, $3, 'WHATSAPP', $4, $5::message_status,
                 gen_random_uuid()::text, 'selado', $6, '4321', $7, $8)
         returning id`,
        [
          h.tenantId,
          r.reservationId,
          r.guestId,
          template,
          status,
          lookup,
          extra.createdAt ?? NOW,
          extra.sentAt ?? null,
        ],
      );
      return rows[0]!.id;
    };
    const sent = await insert('SENT', 'reserva_confirmada', { sentAt: NOW });
    const queued = await insert('QUEUED', 'lembrete_checkin', { createdAt: LATER });

    const out = await exportGuests(h.headers, h.slug, [r.guestId], NOW);
    const g = out.guests[0]!;
    expect(g.consent.whatsapp).toEqual({
      optInAt: optInAt.toISOString(),
      optInVersion: '2026-12-22',
      optInSource: 'DESK',
      optOutAt: optOutAt.toISOString(),
    });
    expect(g.messages).toEqual([
      {
        template: 'reserva_confirmada',
        channel: 'WHATSAPP',
        status: 'SENT',
        createdAt: NOW.toISOString(),
        sentAt: NOW.toISOString(),
        deliveredAt: null,
        readAt: null,
        toLast4: '4321',
      },
      {
        template: 'lembrete_checkin',
        channel: 'WHATSAPP',
        status: 'QUEUED',
        createdAt: LATER.toISOString(),
        sentAt: null,
        deliveredAt: null,
        readAt: null,
        toLast4: '4321',
      },
    ]);
    const messagesText = JSON.stringify(g.messages);
    expect(messagesText).not.toContain(PHONE);
    expect(messagesText).not.toContain('987654321');
    expect(messagesText).not.toContain(lookup);
    expect(messagesText).not.toContain('selado');

    await anonymizeGuests(
      h.headers,
      h.slug,
      { reservationId: r.reservationId, guestIds: [], confirmName: 'Ana Lima' },
      NOW,
    );
    const { rows } = await owner.query<{
      id: string;
      status: string;
      params_enc: string | null;
      to_lookup: string | null;
      to_last4: string | null;
      last_error: string | null;
    }>(
      `select id, status::text, params_enc, to_lookup, to_last4, last_error
         from message_log where id = any($1::uuid[])`,
      [[sent, queued]],
    );
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get(sent)).toMatchObject({
      status: 'SENT',
      params_enc: null,
      to_lookup: null,
      to_last4: null,
    });
    expect(byId.get(queued)).toMatchObject({
      status: 'CANCELLED',
      params_enc: null,
      to_lookup: null,
      to_last4: null,
      last_error: 'ANONYMIZED',
    });
    const audit = await auditOf(h.tenantId, 'guest.anonymized');
    expect(audit[0]!.metadata).toMatchObject({ messages: 2 });
    const guest = await guestRow(r.guestId);
    expect(guest.whatsapp_opt_out_at).toBeNull();
  });
});
