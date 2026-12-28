import { randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';

let requestHeaders = new Headers();
vi.mock('next/headers', () => ({ headers: async () => requestHeaders }));

import { submitPrecheckinAction } from '@/app/pre-checkin/[token]/actions';
import { DOCUMENTS_CONSENT_VERSION } from '@/modules/documents/documents';
import { addCompanion } from '@/modules/guests/companions';
import { SENSITIVE_CONSENT_VERSION } from '@/modules/guests/sensitive';
import { createRoomType } from '@/modules/inventory/inventory';
import {
  PRECHECKIN_ALREADY_SUBMITTED,
  PRECHECKIN_CONSENT_VERSION,
  PrecheckinClosedError,
  PrecheckinSubmitError,
  findPrecheckin,
  issuePrecheckinLink,
  precheckinTokenHash,
  submitPrecheckin,
  uploadPrecheckinDocument,
  type PrecheckinSubmission,
} from '@/modules/guests/precheckin';
import { createDeskReservation } from '@/modules/reservations/desk';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { ForbiddenError, NotFoundError } from '@/server/auth/errors';
import { db } from '@/server/db/client';
import { RateLimitedError } from '@/server/security/rate-limit';
import { lookupHash, openSecret } from '@/server/security/secrets';
import { setStorageForTests } from '@/server/storage/get-storage';
import { MemoryStorage } from '@/server/storage/memory-storage';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner, deleteTenantAsOwner } from '../setup/factories';

process.env.PAYMENTS_ENCRYPTION_KEY = randomBytes(32).toString('base64');

const PASSWORD = 'senha-super-segura';
/** Antes da chegada (2034-02-10); a saída é 2034-02-12. */
const NOW = new Date('2034-02-01T15:00:00Z');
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
  const suffix = `pck-${tag}-${randomUUID().slice(0, 6)}`;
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

async function reservation(h: Hotel, phone?: string, email?: string) {
  const roomId = (await createRoomAsOwner(owner, h.tenantId, h.roomTypeId)).id;
  return createDeskReservation(h.headers, h.slug, {
    guest: { name: 'Carlos Pereira', ...(phone ? { phone } : {}), ...(email ? { email } : {}) },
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
}

const tokenOf = (url: string) => /\/pre-checkin\/([^/?#]+)$/.exec(url)![1]!;
const ip = () => `10.77.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;

const CPF = '529.982.247-25';

/** Ficha completa de um adulto brasileiro. */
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

/** O envio só do principal (slot 0), como o formulário de hoje. */
function primary(data: Record<string, unknown>, consent: boolean): PrecheckinSubmission {
  return { consent, guests: [{ slot: 0, data }] };
}

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  for (const id of tenants) await deleteTenantAsOwner(owner, id);
  await owner.query(`delete from rate_limit_hit where key like 'precheckin:%'`);
  await owner.end();
  await db.$disconnect();
});

describe('pré-check-in por link', () => {
  it('emite o link: só o hash no banco, validade até o fim do dia seguinte à saída', async () => {
    const h = await hotel('issue');
    const { reservationId } = await reservation(h, '+5511987654321');
    const link = await issuePrecheckinLink(h.desk, h.slug, { reservationId }, NOW);
    expect(link.url).toMatch(/\/pre-checkin\/[A-Za-z0-9_-]{43}$/);
    expect(link.whatsappUrl).toMatch(/^https:\/\/wa\.me\/5511987654321\?text=/);
    expect(decodeURIComponent(link.whatsappUrl!.split('text=')[1]!)).toContain(link.url);

    const token = tokenOf(link.url);
    const { rows } = await owner.query<{ token_hash: string; expires_at: Date }>(
      'select token_hash, expires_at from pre_checkin where reservation_id = $1',
      [reservationId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.token_hash).toBe(precheckinTokenHash(token));
    expect(rows[0]!.token_hash).not.toContain(token);
    // Saída 2034-02-12 + 1 dia, até o fim do dia em São Paulo (UTC-3).
    expect(rows[0]!.expires_at.toISOString()).toBe('2034-02-14T03:00:00.000Z');
  });

  it('sem telefone, não há link de WhatsApp', async () => {
    const h = await hotel('nophone');
    const { reservationId } = await reservation(h);
    const link = await issuePrecheckinLink(h.desk, h.slug, { reservationId }, NOW);
    expect(link.whatsappUrl).toBeNull();
  });

  it('a limpeza não emite link', async () => {
    const h = await hotel('perm');
    const { reservationId } = await reservation(h);
    await expect(
      issuePrecheckinLink(h.cleaning, h.slug, { reservationId }, NOW),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('o token do hotel A só acha a reserva do hotel A', async () => {
    const a = await hotel('a');
    const b = await hotel('b');
    const ra = await reservation(a);
    await reservation(b);
    const token = tokenOf((await issuePrecheckinLink(a.desk, a.slug, ra, NOW)).url);
    const found = await findPrecheckin(token, NOW);
    expect(found).not.toBeNull();
    expect(found!.tenantId).toBe(a.tenantId);
    expect(found!.reservationId).toBe(ra.reservationId);
    expect(found!.code).toBe(ra.code);
    expect(found!.checkIn).toBe('2034-02-10');
    expect(found!.checkOut).toBe('2034-02-12');
    expect(found!.submitted).toBe(false);
    // Outro hotel não aparece em nada.
    expect(found!.hotelName).not.toContain(b.slug);
    // Emitir link de reserva de outro hotel: 404.
    await expect(issuePrecheckinLink(b.desk, b.slug, ra, NOW)).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  it('desconhecido e vencido dão o mesmo null', async () => {
    const h = await hotel('exp');
    const r = await reservation(h);
    const token = tokenOf((await issuePrecheckinLink(h.desk, h.slug, r, NOW)).url);
    expect(await findPrecheckin(randomBytes(32).toString('base64url'), NOW)).toBeNull();
    expect(await findPrecheckin('curto', NOW)).toBeNull();
    expect(await findPrecheckin(token, new Date('2034-02-14T02:59:59Z'))).not.toBeNull();
    expect(await findPrecheckin(token, new Date('2034-02-14T03:00:00Z'))).toBeNull();
    await expect(
      submitPrecheckin(token, primary(full, true), ip(), new Date('2034-02-15T00:00:00Z')),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('envio grava a ficha selada, marca recebido e audita só nomes de campos; o segundo é recusado', async () => {
    const h = await hotel('submit');
    const r = await reservation(h);
    const token = tokenOf((await issuePrecheckinLink(h.desk, h.slug, r, NOW)).url);

    const result = await submitPrecheckin(token, primary(full, true), ip(), NOW);
    expect(result.fields).toEqual(expect.arrayContaining(['name', 'cpf', 'travelReason']));

    const { rows } = await owner.query<{
      name: string;
      cpf_enc: string;
      submitted_at: Date | null;
      consent_version: string | null;
    }>(
      `select g.name, g.cpf_enc, p.submitted_at, p.consent_version
         from reservation r join guest g on g.id = r.guest_id
         join pre_checkin p on p.reservation_id = r.id
        where r.id = $1`,
      [r.reservationId],
    );
    expect(rows[0]!.name).toBe(full.name);
    expect(rows[0]!.cpf_enc).not.toContain('52998224725');
    expect(openSecret(rows[0]!.cpf_enc)).toBe('52998224725');
    expect(rows[0]!.submitted_at?.toISOString()).toBe(NOW.toISOString());
    expect(rows[0]!.consent_version).toBe(PRECHECKIN_CONSENT_VERSION);

    const audit = await owner.query<{ actor_user_id: string | null; metadata: object }>(
      `select actor_user_id, metadata from audit_log
        where tenant_id = $1 and action = 'guest.precheckin_submitted'`,
      [h.tenantId],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]!.actor_user_id).toBeNull();
    const serialized = JSON.stringify(audit.rows[0]!.metadata);
    for (const value of [full.name, '52998224725', full.email, full.phone, full.street]) {
      expect(serialized).not.toContain(value);
    }

    expect((await findPrecheckin(token, NOW))!.submitted).toBe(true);
    await expect(submitPrecheckin(token, primary(full, true), ip(), NOW)).rejects.toBeInstanceOf(
      PrecheckinClosedError,
    );
  });

  it('sem consentimento ou com ficha incompleta é recusado e nada é gravado', async () => {
    const h = await hotel('consent');
    const r = await reservation(h);
    const token = tokenOf((await issuePrecheckinLink(h.desk, h.slug, r, NOW)).url);

    await expect(submitPrecheckin(token, primary(full, false), ip(), NOW)).rejects.toBeInstanceOf(
      ZodError,
    );
    const noCpf = { ...full, cpf: undefined };
    const error = await submitPrecheckin(token, primary(noCpf, true), ip(), NOW).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ZodError);
    expect((error as ZodError).issues.map((i) => i.path.join('.'))).toContain('guests.0.cpf');

    const { rows } = await owner.query<{ submitted_at: Date | null; cpf_enc: string | null }>(
      `select p.submitted_at, g.cpf_enc from pre_checkin p
         join reservation r on r.id = p.reservation_id join guest g on g.id = r.guest_id
        where p.reservation_id = $1`,
      [r.reservationId],
    );
    expect(rows[0]!.submitted_at).toBeNull();
    expect(rows[0]!.cpf_enc).toBeNull();
  });

  it('emitir de novo troca o token: o antigo deixa de valer', async () => {
    const h = await hotel('rotate');
    const r = await reservation(h);
    const first = tokenOf((await issuePrecheckinLink(h.desk, h.slug, r, NOW)).url);
    const second = tokenOf((await issuePrecheckinLink(h.desk, h.slug, r, NOW)).url);
    expect(second).not.toBe(first);
    expect(await findPrecheckin(first, NOW)).toBeNull();
    expect(await findPrecheckin(second, NOW)).not.toBeNull();
    await expect(submitPrecheckin(first, primary(full, true), ip(), NOW)).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  it('a 11ª tentativa do mesmo IP em 10 minutos é barrada', async () => {
    const h = await hotel('rate');
    const r = await reservation(h);
    const token = tokenOf((await issuePrecheckinLink(h.desk, h.slug, r, NOW)).url);
    const sameIp = ip();
    // Tokens desconhecidos: só o limite por IP conta (cada token novo tem a própria cota).
    for (let i = 0; i < 10; i++) {
      await expect(
        submitPrecheckin(randomBytes(32).toString('base64url'), primary(full, true), sameIp, NOW),
      ).rejects.toBeInstanceOf(NotFoundError);
    }
    await expect(submitPrecheckin(token, primary(full, true), sameIp, NOW)).rejects.toBeInstanceOf(
      RateLimitedError,
    );
    // Outro IP ainda passa.
    await submitPrecheckin(token, primary(full, true), ip(), NOW);
  });

  it('o 6º envio com o mesmo token em 10 minutos é barrado', async () => {
    const h = await hotel('ratetoken');
    const r = await reservation(h);
    const token = tokenOf((await issuePrecheckinLink(h.desk, h.slug, r, NOW)).url);
    for (let i = 0; i < 5; i++) {
      await expect(submitPrecheckin(token, primary(full, false), ip(), NOW)).rejects.toBeInstanceOf(
        ZodError,
      );
    }
    await expect(submitPrecheckin(token, primary(full, true), ip(), NOW)).rejects.toBeInstanceOf(
      RateLimitedError,
    );
  });

  it('a action pública traduz os erros para o hóspede, em português', async () => {
    const h = await hotel('action');
    const r = await reservation(h);
    const token = tokenOf((await issuePrecheckinLink(h.desk, h.slug, r, NOW)).url);
    requestHeaders = new Headers({ 'x-real-ip': ip() });
    // Os campos do formulário levam o prefixo do hóspede: `g0.` é o principal.
    const form = () => {
      const f = new FormData();
      f.append('slots', '0');
      for (const [key, value] of Object.entries(full)) f.set(`g0.${key}`, value);
      f.set('g0.phone', '(11) 98765-4321');
      return f;
    };

    const noConsent = await submitPrecheckinAction(token, null, form());
    expect(noConsent.ok).toBe(false);
    expect(!noConsent.ok && noConsent.fieldErrors?.consent).toMatch(/confirme/);

    const missing = form();
    missing.delete('g0.cpf');
    missing.set('consent', 'on');
    const incomplete = await submitPrecheckinAction(token, null, missing);
    expect(!incomplete.ok && incomplete.fieldErrors?.['g0.cpf']).toBe('Preencha: CPF.');

    // Acompanhante sem nome: o erro sai no campo dele, com o prefixo do slot.
    const companion = form();
    companion.append('slots', '1');
    companion.set('g1.email', 'acompanhante@example.com');
    companion.set('consent', 'on');
    const unnamed = await submitPrecheckinAction(token, null, companion);
    expect(!unnamed.ok && unnamed.fieldErrors?.['g1.name']).toMatch(/nome completo/);

    const unknown = await submitPrecheckinAction(
      randomBytes(32).toString('base64url'),
      null,
      (() => {
        const f = form();
        f.set('consent', 'on');
        return f;
      })(),
    );
    expect(!unknown.ok && unknown.error).toMatch(/não vale mais/);

    const okForm = form();
    okForm.set('consent', 'on');
    const sent = await submitPrecheckinAction(token, null, okForm);
    expect(sent.ok).toBe(true);
    const again = await submitPrecheckinAction(token, null, okForm);
    expect(!again.ok && again.error).toMatch(/Recebemos sua ficha/);
  });

  it('telefone ou e-mail em branco no link mantém o contato da reserva', async () => {
    const h = await hotel('contact');
    const BOOKED_PHONE = '+5521912345678';
    const BOOKED_EMAIL = 'reserva@example.com';
    const contact = async (reservationId: string) =>
      (
        await owner.query<{ phone: string | null; email: string | null }>(
          `select g.phone, g.email from reservation r join guest g on g.id = r.guest_id
            where r.id = $1`,
          [reservationId],
        )
      ).rows[0]!;

    // Só o telefone: o e-mail da reserva fica.
    const a = await reservation(h, BOOKED_PHONE, BOOKED_EMAIL);
    const ta = tokenOf((await issuePrecheckinLink(h.desk, h.slug, a, NOW)).url);
    await submitPrecheckin(ta, primary({ ...full, email: '' }, true), ip(), NOW);
    expect(await contact(a.reservationId)).toEqual({ phone: full.phone, email: BOOKED_EMAIL });

    // Só o e-mail: o telefone da reserva fica.
    const b = await reservation(h, BOOKED_PHONE, BOOKED_EMAIL);
    const tb = tokenOf((await issuePrecheckinLink(h.desk, h.slug, b, NOW)).url);
    await submitPrecheckin(tb, primary({ ...full, phone: null }, true), ip(), NOW);
    expect(await contact(b.reservationId)).toEqual({ phone: BOOKED_PHONE, email: full.email });
  });

  it('reserva cancelada depois do link: a página dá 404 e o envio é recusado', async () => {
    const h = await hotel('cancel');
    const r = await reservation(h);
    const token = tokenOf((await issuePrecheckinLink(h.desk, h.slug, r, NOW)).url);
    await owner.query(`update reservation set status = 'CANCELLED' where id = $1`, [
      r.reservationId,
    ]);
    expect(await findPrecheckin(token, NOW)).toBeNull();
    await expect(submitPrecheckin(token, primary(full, true), ip(), NOW)).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  it('depois que o hóspede enviou, não se gera link novo', async () => {
    const h = await hotel('afterSubmit'.toLowerCase());
    const r = await reservation(h);
    const token = tokenOf((await issuePrecheckinLink(h.desk, h.slug, r, NOW)).url);
    await submitPrecheckin(token, primary(full, true), ip(), NOW);
    await expect(issuePrecheckinLink(h.desk, h.slug, r, NOW)).rejects.toBeInstanceOf(
      PrecheckinClosedError,
    );
    await expect(issuePrecheckinLink(h.desk, h.slug, r, NOW)).rejects.toThrow(
      PRECHECKIN_ALREADY_SUBMITTED,
    );
    // O link enviado continua o mesmo (mostra "Recebido").
    expect((await findPrecheckin(token, NOW))!.submitted).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Fase 5B (Tarefa 9b): acompanhantes, documentos e dados sensíveis no envio.

function jpeg(size = 200): Uint8Array {
  const bytes = new Uint8Array(randomBytes(size));
  bytes.set([0xff, 0xd8, 0xff, 0xe0], 0);
  return bytes;
}

/** Reserva com `adults` adultos e `children` crianças (capacidade = soma) e o token do link. */
async function family(h: Hotel, adults: number, children = 0) {
  const roomId = (await createRoomAsOwner(owner, h.tenantId, h.roomTypeId)).id;
  const created = await createDeskReservation(h.headers, h.slug, {
    guest: { name: 'Carlos Pereira' },
    stays: [
      {
        roomId,
        ratePlanId: h.ratePlanId,
        checkIn: '2034-02-10',
        checkOut: '2034-02-12',
        adults,
        children,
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

async function upload(token: string, slot: number, kind: 'FRONT' | 'BACK' | 'PASSPORT') {
  return uploadPrecheckinDocument(
    {
      token,
      slot,
      kind,
      consent: true,
      companionAuthorized: slot > 0,
      contentType: 'image/jpeg',
      bytes: jpeg(),
      ip: ip(),
    },
    { now: () => NOW },
  );
}

const CPF_ANA = '111.444.777-35';

/** Acompanhante adulta. */
const ana = {
  ...full,
  name: 'Ana Pereira',
  email: 'ana.pereira@example.com',
  phone: '',
  gender: 'MULHER',
  birthDate: '1987-07-02',
  cpf: CPF_ANA,
};

/** Acompanhante menor (sem CPF próprio; responsável é o slot 0). */
const bia = {
  ...full,
  name: 'Bia Pereira',
  email: 'bia.pereira@example.com',
  phone: '',
  gender: 'MULHER',
  birthDate: '2024-05-01',
  cpf: '',
};

const SENSITIVE = { race: 'PARDA', disability: 'NAO', disabilityType: '' };

async function guestsOf(reservationId: string) {
  const { rows } = await owner.query<{
    guest_id: string;
    name: string;
    is_primary: boolean;
    guardian_guest_id: string | null;
  }>(
    `select g.id as guest_id, g.name, rg.is_primary, rg.guardian_guest_id
       from reservation_guest rg join guest g on g.id = rg.guest_id
      where rg.reservation_id = $1 order by rg.position`,
    [reservationId],
  );
  return rows;
}

describe('envio do pré-check-in com acompanhantes, documentos e dados sensíveis', () => {
  beforeAll(() => setStorageForTests(new MemoryStorage()));
  afterAll(() => setStorageForTests(null));

  it('liga os documentos de cada slot ao hóspede certo e cria o acompanhante', async () => {
    const h = await hotel('slots');
    const r = await family(h, 2);
    const front = await upload(r.token, 0, 'FRONT');
    const passport = await upload(r.token, 1, 'PASSPORT');

    const result = await submitPrecheckin(
      r.token,
      {
        consent: true,
        documentsConsent: true,
        guests: [
          { slot: 0, data: full, documentIds: [front.documentId] },
          { slot: 1, data: ana, documentIds: [passport.documentId] },
        ],
      },
      ip(),
      NOW,
    );

    const guests = await guestsOf(r.reservationId);
    expect(guests.map((g) => g.name)).toEqual([full.name, ana.name]);
    const anaId = guests[1]!.guest_id;
    expect(result.guests).toEqual([
      { slot: 0, guestId: guests[0]!.guest_id, created: false },
      { slot: 1, guestId: anaId, created: true },
    ]);
    const docs = await owner.query<{ id: string; guest_id: string | null }>(
      'select id, guest_id from guest_document where reservation_id = $1',
      [r.reservationId],
    );
    const byId = new Map(docs.rows.map((d) => [d.id, d.guest_id]));
    expect(byId.get(front.documentId)).toBe(guests[0]!.guest_id);
    expect(byId.get(passport.documentId)).toBe(anaId);

    const pc = await owner.query<{ documents_consent_version: string | null }>(
      'select documents_consent_version from pre_checkin where reservation_id = $1',
      [r.reservationId],
    );
    expect(pc.rows[0]!.documents_consent_version).toBe(DOCUMENTS_CONSENT_VERSION);
    // O CPF da acompanhante grava o hash de busca.
    const lookup = await owner.query<{ cpf_lookup: string | null }>(
      'select cpf_lookup from guest where id = $1',
      [anaId],
    );
    expect(lookup.rows[0]!.cpf_lookup).toBe(lookupHash('11144477735'));
  });

  it('um envio com o link novo não liga os documentos que a reemissão deixou órfãos', async () => {
    const h = await hotel('reissue');
    const r = await family(h, 2);
    const old = await upload(r.token, 0, 'FRONT');
    const fresh = tokenOf(
      (await issuePrecheckinLink(h.desk, h.slug, { reservationId: r.reservationId }, NOW)).url,
    );
    const current = await upload(fresh, 0, 'BACK');

    await submitPrecheckin(
      fresh,
      {
        consent: true,
        // Mesmo listando o id antigo: ele é do link anterior e não volta.
        guests: [{ slot: 0, data: full, documentIds: [old.documentId, current.documentId] }],
      },
      ip(),
      NOW,
    );

    const docs = await owner.query<{
      id: string;
      guest_id: string | null;
      delete_reason: string | null;
    }>('select id, guest_id, delete_reason from guest_document where reservation_id = $1', [
      r.reservationId,
    ]);
    const byId = new Map(docs.rows.map((d) => [d.id, d]));
    expect(byId.get(old.documentId)).toMatchObject({ guest_id: null, delete_reason: 'ORPHAN' });
    expect(byId.get(current.documentId)!.guest_id).not.toBeNull();
  });

  it('foto de acompanhante removido no mesmo slot não vai para a pessoa nova: vira órfã', async () => {
    const h = await hotel('reuse');
    const r = await family(h, 2);
    // Quem estava no slot 1 subiu frente e verso e foi removido do formulário.
    const front = await upload(r.token, 1, 'FRONT');
    const back = await upload(r.token, 1, 'BACK');
    // Foto do principal listada no slot errado também não é ligada.
    const misplaced = await upload(r.token, 0, 'PASSPORT');

    const result = await submitPrecheckin(
      r.token,
      {
        consent: true,
        guests: [
          { slot: 0, data: full },
          { slot: 1, data: ana, documentIds: [misplaced.documentId] },
        ],
      },
      ip(),
      NOW,
    );

    const anaId = result.guests[1]!.guestId;
    const docs = await owner.query<{
      id: string;
      guest_id: string | null;
      delete_reason: string | null;
    }>('select id, guest_id, delete_reason from guest_document where reservation_id = $1', [
      r.reservationId,
    ]);
    expect(docs.rows.filter((d) => d.guest_id === anaId)).toHaveLength(0);
    for (const id of [front.documentId, back.documentId, misplaced.documentId]) {
      expect(docs.rows.find((d) => d.id === id)).toMatchObject({
        guest_id: null,
        delete_reason: 'ORPHAN',
      });
    }
  });

  it('REQUIRED: foto solta do slot que ninguém listou não vale para quem não mandou nada', async () => {
    const h = await hotel('reusereq');
    await owner.query(
      `insert into tenant_settings (tenant_id, precheckin_documents, updated_at) values ($1, 'REQUIRED', now())
       on conflict (tenant_id) do update set precheckin_documents = 'REQUIRED'`,
      [h.tenantId],
    );
    const r = await family(h, 2);
    const own = await upload(r.token, 0, 'PASSPORT');
    const removed = await upload(r.token, 1, 'PASSPORT');

    const error = await submitPrecheckin(
      r.token,
      {
        consent: true,
        documentsConsent: true,
        guests: [
          { slot: 0, data: full, documentIds: [own.documentId] },
          { slot: 1, data: ana },
        ],
      },
      ip(),
      NOW,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PrecheckinSubmitError);
    expect((error as PrecheckinSubmitError).code).toBe('DOCUMENTS_REQUIRED');
    expect((error as Error).message).toBe('Falta a foto do documento de Ana Pereira.');
    // Recusado: nada muda, a foto solta continua lá (a transação desfaz tudo).
    const { rows } = await owner.query<{ deleted_at: Date | null }>(
      'select deleted_at from guest_document where id = $1',
      [removed.documentId],
    );
    expect(rows[0]!.deleted_at).toBeNull();
  });

  it('acompanhante com o CPF de quem a recepção cadastrou: só preenche o que está vazio', async () => {
    const h = await hotel('match');
    const r = await family(h, 2);
    const { guestId } = await addCompanion(h.desk, h.slug, {
      reservationId: r.reservationId,
      data: { name: 'Ana Lima', cpf: CPF_ANA },
    });

    const result = await submitPrecheckin(
      r.token,
      {
        consent: true,
        guests: [
          { slot: 0, data: full },
          { slot: 1, data: ana },
        ],
      },
      ip(),
      NOW,
    );
    expect(result.guests[1]).toEqual({ slot: 1, guestId, created: false });

    const guests = await guestsOf(r.reservationId);
    expect(guests).toHaveLength(2);
    const row = await owner.query<{ name: string; birth_date: Date | null; email: string | null }>(
      'select name, birth_date, email from guest where id = $1',
      [guestId],
    );
    // O nome já estava preenchido: fica. Nascimento e e-mail estavam vazios: preenchidos.
    expect(row.rows[0]!.name).toBe('Ana Lima');
    expect(row.rows[0]!.birth_date?.toISOString().slice(0, 10)).toBe(ana.birthDate);
    expect(row.rows[0]!.email).toBe(ana.email);

    // O audit do envio diz quais campos daquele hóspede mudaram (só nomes).
    const audit = await owner.query<{ metadata: { guests: Array<Record<string, unknown>> } }>(
      `select metadata from audit_log
        where tenant_id = $1 and action = 'guest.precheckin_submitted'`,
      [h.tenantId],
    );
    const entry = audit.rows[0]!.metadata.guests.find((g) => g.slot === 1)!;
    expect(entry).toMatchObject({ guestId, created: false });
    expect(entry.fields).toEqual(expect.arrayContaining(['birthDate', 'email']));
    expect(entry.fields).not.toContain('name');
    expect(JSON.stringify(audit.rows[0]!.metadata)).not.toContain(ana.email);
  });

  it('motivo e transporte diferentes no acompanhante: a reserva fica com os do principal', async () => {
    const h = await hotel('shared');
    const r = await family(h, 3);
    await submitPrecheckin(
      r.token,
      {
        consent: true,
        guests: [
          { slot: 0, data: full },
          { slot: 1, data: { ...ana, travelReason: 'COMPRAS', transportMode: 'ONIBUS' } },
          {
            slot: 2,
            data: {
              ...ana,
              name: 'Clara Pereira',
              email: 'clara.pereira@example.com',
              cpf: '123.456.789-09',
              travelReason: 'ESTUDOS_CURSOS',
              transportMode: 'MOTO',
            },
          },
        ],
      },
      ip(),
      NOW,
    );
    const { rows } = await owner.query<{ travel_reason: string; transport_mode: string }>(
      'select travel_reason, transport_mode from reservation where id = $1',
      [r.reservationId],
    );
    expect(rows[0]).toEqual({
      travel_reason: full.travelReason,
      transport_mode: full.transportMode,
    });
  });

  it('acompanhantes novos além da capacidade: COMPANION_LIMIT e nada gravado', async () => {
    const h = await hotel('limit');
    const r = await family(h, 2);
    await addCompanion(h.desk, h.slug, {
      reservationId: r.reservationId,
      data: { name: 'Outro Acompanhante' },
    });

    const error = await submitPrecheckin(
      r.token,
      {
        consent: true,
        guests: [
          { slot: 0, data: full },
          { slot: 1, data: ana },
        ],
      },
      ip(),
      NOW,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PrecheckinSubmitError);
    expect((error as PrecheckinSubmitError).code).toBe('COMPANION_LIMIT');
    expect((error as Error).message).toBe(
      'A reserva já tem todos os hóspedes cadastrados. Fale com a recepção.',
    );
    expect(await guestsOf(r.reservationId)).toHaveLength(2);
    expect((await findPrecheckin(r.token, NOW))!.submitted).toBe(false);
  });

  it('REQUIRED: adulto sem foto é recusado pelo nome; menor sem foto passa', async () => {
    const h = await hotel('required');
    await owner.query(
      `insert into tenant_settings (tenant_id, precheckin_documents, updated_at) values ($1, 'REQUIRED', now())
       on conflict (tenant_id) do update set precheckin_documents = 'REQUIRED'`,
      [h.tenantId],
    );
    const r = await family(h, 2, 1);
    const front = await upload(r.token, 0, 'FRONT');
    const back = await upload(r.token, 0, 'BACK');
    const anaIds: string[] = [];
    const submission = (): PrecheckinSubmission => ({
      consent: true,
      documentsConsent: true,
      guests: [
        { slot: 0, data: full, documentIds: [front.documentId, back.documentId] },
        { slot: 1, data: ana, documentIds: anaIds },
        { slot: 2, data: bia, guardianSlot: 0 },
      ],
    });

    const error = await submitPrecheckin(r.token, submission(), ip(), NOW).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PrecheckinSubmitError);
    expect((error as PrecheckinSubmitError).code).toBe('DOCUMENTS_REQUIRED');
    expect((error as Error).message).toBe('Falta a foto do documento de Ana Pereira.');
    expect(await guestsOf(r.reservationId)).toHaveLength(1);

    anaIds.push((await upload(r.token, 1, 'PASSPORT')).documentId);
    await submitPrecheckin(r.token, submission(), ip(), NOW);
    const guests = await guestsOf(r.reservationId);
    expect(guests.map((g) => g.name)).toEqual([full.name, ana.name, bia.name]);
    // A menor tem a responsável hóspede da reserva (o principal).
    expect(guests[2]!.guardian_guest_id).toBe(guests[0]!.guest_id);
  });

  it('REQUIRED: foto de outra reserva não vale; a mensagem usa o nome digitado no link', async () => {
    const h = await hotel('reqmatch');
    await owner.query(
      `insert into tenant_settings (tenant_id, precheckin_documents, updated_at) values ($1, 'REQUIRED', now())
       on conflict (tenant_id) do update set precheckin_documents = 'REQUIRED'`,
      [h.tenantId],
    );
    const r = await family(h, 2);
    const earlier = await family(h, 1);
    const { guestId } = await addCompanion(h.desk, h.slug, {
      reservationId: r.reservationId,
      data: { name: 'Ana Lima', cpf: CPF_ANA },
    });
    const balcaoDocument = (reservationId: string) =>
      owner.query(
        `insert into guest_document
           (id, tenant_id, guest_id, reservation_id, kind, mime, size_bytes, consent_version)
         values (gen_random_uuid(), $1, $2, $3, 'PASSPORT', 'image/jpeg', 200, $4)`,
        [h.tenantId, guestId, reservationId, DOCUMENTS_CONSENT_VERSION],
      );
    // Foto ligada à hóspede, mas de outra reserva: não conta nesta.
    await balcaoDocument(earlier.reservationId);
    const own = await upload(r.token, 0, 'PASSPORT');
    const submission = (): PrecheckinSubmission => ({
      consent: true,
      documentsConsent: true,
      guests: [
        { slot: 0, data: full, documentIds: [own.documentId] },
        { slot: 1, data: ana },
      ],
    });

    const error = await submitPrecheckin(r.token, submission(), ip(), NOW).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PrecheckinSubmitError);
    expect((error as PrecheckinSubmitError).code).toBe('DOCUMENTS_REQUIRED');
    // O nome que quem tem o link digitou, nunca o do cadastro da recepção.
    expect((error as Error).message).toBe('Falta a foto do documento de Ana Pereira.');

    // A foto que a recepção ligou nesta reserva vale.
    await balcaoDocument(r.reservationId);
    const result = await submitPrecheckin(r.token, submission(), ip(), NOW);
    expect(result.guests[1]).toEqual({ slot: 1, guestId, created: false });
  });

  it('dados sensíveis do principal: sem o aceite, ignorados; com o aceite, SELF', async () => {
    const h = await hotel('sensself');
    const r = await family(h, 1);
    await submitPrecheckin(
      r.token,
      { consent: true, guests: [{ slot: 0, data: full, sensitive: SENSITIVE }] },
      ip(),
      NOW,
    );
    const none = await owner.query('select 1 from guest_sensitive where tenant_id = $1', [
      h.tenantId,
    ]);
    expect(none.rows).toHaveLength(0);
    const pc = await owner.query<{ sensitive_consent_version: string | null }>(
      'select sensitive_consent_version from pre_checkin where reservation_id = $1',
      [r.reservationId],
    );
    expect(pc.rows[0]!.sensitive_consent_version).toBeNull();

    const r2 = await family(h, 1);
    await submitPrecheckin(
      r2.token,
      {
        consent: true,
        guests: [{ slot: 0, data: full, sensitive: SENSITIVE, sensitiveConsent: true }],
      },
      ip(),
      NOW,
    );
    const row = await owner.query<{ consented_by: string; source: string; race_enc: string }>(
      `select s.consented_by, s.source, s.race_enc from guest_sensitive s
         join reservation r on r.guest_id = s.guest_id where r.id = $1`,
      [r2.reservationId],
    );
    expect(row.rows[0]).toMatchObject({ consented_by: 'SELF', source: 'PRECHECKIN' });
    expect(row.rows[0]!.race_enc).not.toContain('PARDA');
    const pc2 = await owner.query<{ sensitive_consent_version: string | null }>(
      'select sensitive_consent_version from pre_checkin where reservation_id = $1',
      [r2.reservationId],
    );
    expect(pc2.rows[0]!.sensitive_consent_version).toBe(SENSITIVE_CONSENT_VERSION);
  });

  it('dados sensíveis de acompanhante adulto são recusados', async () => {
    const h = await hotel('sensadult');
    const r = await family(h, 2);
    const error = await submitPrecheckin(
      r.token,
      {
        consent: true,
        guests: [
          { slot: 0, data: full },
          { slot: 1, data: ana, sensitive: SENSITIVE, sensitiveConsent: true },
        ],
      },
      ip(),
      NOW,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PrecheckinSubmitError);
    expect((error as PrecheckinSubmitError).code).toBe('SENSITIVE_NOT_ALLOWED');
    const rows = await owner.query('select 1 from guest_sensitive where tenant_id = $1', [
      h.tenantId,
    ]);
    expect(rows.rows).toHaveLength(0);
    expect(await guestsOf(r.reservationId)).toHaveLength(1);
  });

  it('menor com o principal como responsável e a confirmação: GUARDIAN', async () => {
    const h = await hotel('sensminor');
    const r = await family(h, 1, 1);
    const result = await submitPrecheckin(
      r.token,
      {
        consent: true,
        guests: [
          { slot: 0, data: full },
          {
            slot: 1,
            data: bia,
            guardianSlot: 0,
            guardianConfirmed: true,
            sensitive: SENSITIVE,
            sensitiveConsent: true,
          },
        ],
      },
      ip(),
      NOW,
    );
    const minorId = result.guests[1]!.guestId;
    const row = await owner.query<{ consented_by: string; guardian_guest_id: string | null }>(
      'select consented_by, guardian_guest_id from guest_sensitive where guest_id = $1',
      [minorId],
    );
    expect(row.rows[0]).toEqual({
      consented_by: 'GUARDIAN',
      guardian_guest_id: result.guests[0]!.guestId,
    });
    const audit = await owner.query<{ metadata: object }>(
      `select metadata from audit_log where tenant_id = $1 and action = 'guest.sensitive_updated'`,
      [h.tenantId],
    );
    expect(audit.rows).toHaveLength(1);
    expect(JSON.stringify(audit.rows[0]!.metadata)).not.toContain('PARDA');
  });
});
