import { randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ZodError } from 'zod';

import { createRoomType } from '@/modules/inventory/inventory';
import {
  GuestAnonymizedError,
  fichaSchemaFor,
  getFicha,
  saveFicha,
  writeFicha,
} from '@/modules/guests/ficha';
import { loadFnrhDomains } from '@/modules/guests/fnrh-domains';
import { createDeskReservation } from '@/modules/reservations/desk';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { ForbiddenError, NotFoundError } from '@/server/auth/errors';
import { db } from '@/server/db/client';
import { withTenant, type TenantTx } from '@/server/db/tenant';
import { openSecret } from '@/server/security/secrets';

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

// Slugs `hotel-fic-*` com sufixo aleatório: o banco de teste é compartilhado.
async function hotel(tag: string): Promise<Hotel> {
  const suffix = `fic-${tag}-${randomUUID().slice(0, 6)}`;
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
        adults: 1,
      },
    ],
  });
  const { rows } = await owner.query<{ guest_id: string }>(
    'select guest_id from reservation where id = $1',
    [created.reservationId],
  );
  return { ...created, guestId: rows[0]!.guest_id };
}

/** A ficha do principal (único hóspede destas reservas). */
async function primaryFicha(h: Hotel, code: string) {
  const view = await getFicha(h.desk, h.slug, code);
  expect(view.guests).toHaveLength(1);
  return { ...view, ...view.guests[0]! };
}

const CPF = '529.982.247-25';
const PASSPORT = 'AB1234567';
const GUARDIAN = 'RG 12.345.678-9';

/** Ficha de uma brasileira menor no check-in (2034-02-10), com responsável. */
const full = {
  name: 'Beatriz Lima',
  socialName: 'Bia Lima',
  phone: '+5511987654321',
  email: 'beatriz.lima@example.com',
  nationalityCountry: 'BR',
  residenceCountry: 'BR',
  gender: 'MULHER',
  birthDate: '2020-07-15',
  cpf: CPF,
  documentType: 'PASSAPORTE',
  documentNumber: PASSPORT,
  zipCode: '01310-100',
  street: 'Avenida Paulista',
  number: '1000',
  complement: 'apto 12',
  district: 'Bela Vista',
  cityCode: '3550308',
  cityName: 'São Paulo',
  state: 'SP',
  guardianDocument: GUARDIAN,
  travelReason: 'LAZER_FERIAS',
  transportMode: 'AVIAO',
};

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  for (const id of tenants) await deleteTenantAsOwner(owner, id);
  await owner.end();
  await db.$disconnect();
});

describe('ficha do hóspede', () => {
  it('a recepção grava: documentos selados, audit só com nomes de campos', async () => {
    const h = await hotel('save');
    const { reservationId, guestId, code } = await reservation(h);

    const before = await primaryFicha(h, code);
    expect(before.status.complete).toBe(false);

    const result = await saveFicha(h.desk, h.slug, { reservationId, guestId, data: full });
    expect(result.fields).toEqual(
      expect.arrayContaining(['name', 'cpf', 'documentNumber', 'guardianDocument', 'travelReason']),
    );

    const { rows } = await owner.query<{
      name: string;
      cpf_enc: string;
      document_number_enc: string;
      guardian_document_enc: string;
      birth_date: string;
      zip_code: string;
      travel_reason: string;
      transport_mode: string;
    }>(
      `select g.name, g.cpf_enc, g.document_number_enc, g.guardian_document_enc,
              to_char(g.birth_date, 'YYYY-MM-DD') as birth_date, g.zip_code,
              r.travel_reason, r.transport_mode
         from reservation r join guest g on g.id = r.guest_id
        where r.id = $1`,
      [reservationId],
    );
    const row = rows[0]!;
    expect(row.name).toBe('Beatriz Lima');
    expect(row.birth_date).toBe('2020-07-15');
    expect(row.zip_code).toBe('01310100');
    expect(row.travel_reason).toBe('LAZER_FERIAS');
    expect(row.transport_mode).toBe('AVIAO');
    // Documentos nunca em claro no banco.
    for (const [sealed, plain] of [
      [row.cpf_enc, '52998224725'],
      [row.document_number_enc, PASSPORT],
      [row.guardian_document_enc, GUARDIAN],
    ] as const) {
      expect(sealed).not.toBe(plain);
      expect(sealed).not.toContain(plain);
      expect(openSecret(sealed)).toBe(plain);
    }

    const audit = await owner.query<{ action: string; metadata: Record<string, unknown> }>(
      `select action, metadata from audit_log where tenant_id = $1 and action = 'guest.ficha_updated'`,
      [h.tenantId],
    );
    expect(audit.rows).toHaveLength(1);
    const metadata = audit.rows[0]!.metadata;
    expect(Object.keys(metadata)).toEqual(['fields']);
    const serialized = JSON.stringify(metadata);
    // Nenhum valor de campo no audit: nem texto, nem documento, nem data.
    for (const value of [...Object.values(full), '52998224725', '01310100', '2020-07-15']) {
      if (/^[A-Z_]+$/.test(value) || value.length < 3) continue; // códigos como LAZER/BR/SP
      expect(serialized).not.toContain(value);
    }
    // Nem os códigos aparecem como valores: só nomes de campos.
    for (const field of metadata.fields as string[]) expect(field).toMatch(/^[a-z][A-Za-z]+$/);

    const after = await primaryFicha(h, code);
    expect(after.status).toEqual({ complete: true, missing: [], stale: [] });
    // A tela nunca recebe o documento inteiro.
    expect(JSON.stringify(after)).not.toContain(PASSPORT);
    expect(JSON.stringify(after)).not.toContain('52998224725');
  });

  it('documento em branco mantém o já gravado; sem mudança não audita', async () => {
    const h = await hotel('keep');
    const { reservationId, guestId } = await reservation(h);
    await saveFicha(h.desk, h.slug, { reservationId, guestId, data: full });
    const rest = { ...full, cpf: undefined, documentNumber: undefined, guardianDocument: '' };
    const again = await saveFicha(h.desk, h.slug, { reservationId, guestId, data: rest });
    expect(again.fields).toEqual([]);
    const { rows } = await owner.query<{ n: number; doc: string | null }>(
      `select (select count(*)::int from audit_log where tenant_id = $1
                and action = 'guest.ficha_updated') as n,
              (select g.document_number_enc from reservation r join guest g on g.id = r.guest_id
                where r.id = $2) as doc`,
      [h.tenantId, reservationId],
    );
    expect(rows[0]!.n).toBe(1);
    expect(openSecret(rows[0]!.doc!)).toBe(PASSPORT);
  });

  it('trocar o tipo do documento sem o número novo é recusado e nada muda', async () => {
    const h = await hotel('doctype');
    const { reservationId, guestId } = await reservation(h);
    await saveFicha(h.desk, h.slug, { reservationId, guestId, data: full });
    const swap = { ...full, cpf: undefined, documentType: 'DNI', documentNumber: undefined };
    const error = await saveFicha(h.desk, h.slug, { reservationId, guestId, data: swap }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ZodError);
    expect((error as ZodError).issues).toEqual([
      expect.objectContaining({
        path: ['data', 'documentNumber'],
        message: 'Informe o número do novo documento.',
      }),
    ]);
    const { rows } = await owner.query<{ type: string; doc: string }>(
      `select g.document_type as type, g.document_number_enc as doc
         from reservation r join guest g on g.id = r.guest_id where r.id = $1`,
      [reservationId],
    );
    expect(rows[0]!.type).toBe('PASSAPORTE');
    expect(openSecret(rows[0]!.doc)).toBe(PASSPORT);
    // Com o número novo, a troca passa.
    await saveFicha(h.desk, h.slug, {
      reservationId,
      guestId,
      data: { ...swap, documentNumber: 'X998877' },
    });
  });

  it('anonimização que chega no meio da gravação vence: o hóspede não é regravado', async () => {
    const h = await hotel('race');
    const { reservationId, guestId } = await reservation(h);
    // A ficha já foi lida (sem anonimização); a LGPD anonimiza antes da escrita do hóspede.
    const anonymizeFirst = (tx: TenantTx): TenantTx =>
      new Proxy(tx, {
        get(target, prop, receiver) {
          if (prop !== 'guest') return Reflect.get(target, prop, receiver);
          const guest = target.guest;
          const before =
            <A extends unknown[], R>(write: (...args: A) => R) =>
            async (...args: A) => {
              await owner.query(
                `update guest set anonymized_at = now(), name = 'Anonimizado' where id = $1`,
                [guestId],
              );
              return write(...args);
            };
          return new Proxy(guest, {
            get(g, key, r) {
              const value = Reflect.get(g, key, r) as unknown;
              if ((key === 'update' || key === 'updateMany') && typeof value === 'function') {
                return before((value as (...a: unknown[]) => unknown).bind(g));
              }
              return value;
            },
          });
        },
      });
    await expect(
      withTenant(h.tenantId, (tx) =>
        writeFicha(anonymizeFirst(tx), h.tenantId, reservationId, guestId, (_checkIn, domains) =>
          fichaSchemaFor(domains).parse(full),
        ),
      ),
    ).rejects.toBeInstanceOf(GuestAnonymizedError);
    const after = await owner.query<{ name: string; anonymized: boolean; doc: string | null }>(
      `select name, anonymized_at is not null as anonymized, document_number_enc as doc
         from guest where id = $1`,
      [guestId],
    );
    expect(after.rows[0]).toEqual({ name: 'Anonimizado', anonymized: true, doc: null });
  });

  it('a recepção não grava a ficha de hóspede anonimizado', async () => {
    const h = await hotel('anon');
    const { reservationId, guestId } = await reservation(h);
    await owner.query(
      `update guest set anonymized_at = now(), name = 'Anonimizado'
        where id = (select guest_id from reservation where id = $1)`,
      [reservationId],
    );
    await expect(
      saveFicha(h.desk, h.slug, { reservationId, guestId, data: full }),
    ).rejects.toBeInstanceOf(GuestAnonymizedError);
    const { rows } = await owner.query<{ name: string; n: number }>(
      `select g.name, (select count(*)::int from audit_log where tenant_id = $2
                         and action = 'guest.ficha_updated') as n
         from reservation r join guest g on g.id = r.guest_id where r.id = $1`,
      [reservationId, h.tenantId],
    );
    expect(rows[0]).toEqual({ name: 'Anonimizado', n: 0 });
  });

  it('estrangeiro sem CPF fica com a ficha completa', async () => {
    const h = await hotel('foreign');
    const { reservationId, guestId, code } = await reservation(h);
    await saveFicha(h.desk, h.slug, {
      reservationId,
      guestId,
      data: {
        name: 'John Smith',
        email: 'john@example.com',
        nationalityCountry: 'US',
        residenceCountry: 'US',
        gender: 'HOMEM',
        birthDate: '1980-01-02',
        documentType: 'PASSAPORTE',
        documentNumber: 'X99887766',
        travelReason: 'NEGOCIOS',
        transportMode: 'AVIAO',
      },
    });
    expect((await primaryFicha(h, code)).status).toEqual({
      complete: true,
      missing: [],
      stale: [],
    });
    const { rows } = await owner.query<{ type: string }>(
      `select g.nationality_type as type from reservation r join guest g on g.id = r.guest_id
        where r.id = $1`,
      [reservationId],
    );
    // A coluna da 5A segue o país (a v2 não tem tipo de nacionalidade).
    expect(rows[0]!.type).toBe('ESTRANGEIRO');
  });

  it('domínios oficiais: semeados pela migração, com rótulos em pt-BR', async () => {
    const h = await hotel('domains');
    const domains = await withTenant(h.tenantId, (tx) => loadFnrhDomains(tx));
    expect(domains['pessoas/generos'].map((o) => o.code).sort()).toEqual(
      ['HOMEM', 'MULHER', 'NAOINFORMADO', 'OUTRO'].sort(),
    );
    expect(domains['pessoas/generos'].find((o) => o.code === 'HOMEM')).toEqual({
      code: 'HOMEM',
      label: 'Homem',
      active: true,
    });
    expect(domains['fnrh/motivos_viagem'].map((o) => o.code)).toContain('LAZER_FERIAS');
    expect(domains['pessoas/tipos_documento'].map((o) => o.code).sort()).toEqual([
      'CPF',
      'PASSAPORTE',
    ]);
  });

  it('código antigo (NAO_BINARIO) é recusado; gravado antes, aparece vazio para escolher de novo', async () => {
    const h = await hotel('stale');
    const { reservationId, guestId, code } = await reservation(h);
    const error = await saveFicha(h.desk, h.slug, {
      reservationId,
      guestId,
      data: { ...full, gender: 'NAO_BINARIO' },
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ZodError);
    expect((error as ZodError).issues.map((i) => i.path)).toEqual([['data', 'gender']]);

    await saveFicha(h.desk, h.slug, { reservationId, guestId, data: full });
    // Uma ficha com código que não existe mais (o motivo `OUTRO` da 5A não tem equivalente).
    await owner.query(`update reservation set travel_reason = 'OUTRO' where id = $1`, [
      reservationId,
    ]);
    const view = await primaryFicha(h, code);
    expect(view.status).toEqual({
      complete: false,
      missing: ['Motivo da viagem'],
      stale: ['travelReason'],
    });
    expect(view.values.travelReason).toBe('');
  });

  it('a Limpeza não lê nem grava a ficha; dado inválido é recusado; outro hotel: 404', async () => {
    const h = await hotel('deny');
    const other = await hotel('other');
    const { reservationId, guestId, code } = await reservation(h);
    await expect(getFicha(h.cleaning, h.slug, code)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(
      saveFicha(h.cleaning, h.slug, { reservationId, guestId, data: full }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    await expect(
      saveFicha(h.desk, h.slug, {
        reservationId,
        guestId,
        data: { ...full, cpf: '111.111.111-11' },
      }),
    ).rejects.toBeInstanceOf(ZodError);
    await expect(
      saveFicha(other.headers, other.slug, { reservationId, guestId, data: full }),
    ).rejects.toBeInstanceOf(NotFoundError);
    const { rows } = await owner.query<{ n: number }>(
      `select count(*)::int as n from audit_log
        where tenant_id = any($1::uuid[]) and action = 'guest.ficha_updated'`,
      [[h.tenantId, other.tenantId]],
    );
    expect(rows[0]!.n).toBe(0);
  });
});
