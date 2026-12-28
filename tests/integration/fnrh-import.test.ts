import { randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { FnrhPrecheckin } from '@/modules/fnrh/api/client';
import { FakeFnrh } from '@/modules/fnrh/api/fake-client';
import { connectFnrh } from '@/modules/fnrh/connection';
import { getFicha, saveFicha } from '@/modules/guests/ficha';
import { createRoomType } from '@/modules/inventory/inventory';
import { createDeskReservation } from '@/modules/reservations/desk';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { db } from '@/server/db/client';
import type { OwnerQuery } from '@/server/db/owner';
import { runFnrhImportPrecheckins } from '@/worker/jobs/fnrh-import-precheckins';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner, deleteTenantAsOwner } from '../setup/factories';

process.env.PAYMENTS_ENCRYPTION_KEY = randomBytes(32).toString('base64');

const PASSWORD = 'senha-super-segura';
/** 12h em São Paulo: a janela é de 2034-03-01 a 2034-03-08. */
const NOW = new Date('2034-03-01T15:00:00.000Z');
const CREDENTIAL = {
  user: 'usuario-da-api',
  key: 'chave-super-secreta-123',
  requesterCpf: '123.456.789-09',
};
const CPF = '529.982.247-25';

let owner: pg.Client;
const tenants: string[] = [];

interface Hotel {
  tenantId: string;
  slug: string;
  headers: Headers;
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

// Slugs `hotel-fim-*` com sufixo aleatório: o banco de teste é compartilhado.
async function hotel(tag: string, { connect = true } = {}): Promise<Hotel> {
  const suffix = `fim-${tag}-${randomUUID().slice(0, 6)}`;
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
    name: 'Casal',
    baseOccupancy: 2,
    maxOccupancy: 2,
    basePrice: 25000,
  });
  const { rows } = await owner.query<{ id: string }>(
    'select id from rate_plan where room_type_id = $1',
    [type.id],
  );
  if (connect) await connectFnrh(headers, slug, CREDENTIAL, { client: new FakeFnrh() });
  return {
    tenantId: reg.tenantId,
    slug,
    headers,
    desk: await member(reg.tenantId, `${suffix}-recepcao`, 'front_desk'),
    roomTypeId: type.id,
    ratePlanId: rows[0]!.id,
  };
}

/** Reserva confirmada com a ficha do principal gravada (CPF e e-mail, sem endereço). */
async function reservation(h: Hotel, checkIn = '2034-03-03', checkOut = '2034-03-05') {
  const roomId = (await createRoomAsOwner(owner, h.tenantId, h.roomTypeId)).id;
  const created = await createDeskReservation(h.headers, h.slug, {
    guest: { name: 'Carlos Pereira' },
    stays: [{ roomId, ratePlanId: h.ratePlanId, checkIn, checkOut, adults: 1, children: 0 }],
  });
  const view = await getFicha(h.desk, h.slug, created.code);
  const guestId = view.guests[0]!.guestId;
  await saveFicha(h.desk, h.slug, {
    reservationId: created.reservationId,
    guestId,
    data: { name: 'Carlos Pereira', email: 'carlos@hotel.example.com', cpf: CPF },
  });
  return { ...created, guestId };
}

function precheckin(over: Partial<FnrhPrecheckin> = {}): FnrhPrecheckin {
  return {
    hospedeId: 'GOV-H-77',
    nome: 'Carlos Pereira da Silva',
    nomeSocial: null,
    nacionalidade: 'BR',
    genero: 'HOMEM',
    dataNascimento: '1985-03-20',
    documento: { tipo: 'CPF', numero: '52998224725' },
    contato: {
      email: 'outro@example.com',
      telefone: '11987654321',
      cep: '01310100',
      logradouro: 'Avenida Paulista',
      numero: '1000',
      complemento: null,
      bairro: 'Bela Vista',
      paisResidencia: 'BR',
      cidadeId: 3550308,
      uf: 'SP',
    },
    raca: 'PARDA',
    deficiencia: 'NAO',
    tipoDeficiencia: null,
    ...over,
  };
}

/** Só os hotéis do teste: os outros arquivos rodam no mesmo banco. */
function only(...tenantIds: string[]): OwnerQuery {
  return {
    async query<R extends Record<string, unknown>>() {
      return { rows: tenantIds.map((id) => ({ id })) as unknown as R[] };
    },
  };
}

function run(fake: FakeFnrh, ...tenantIds: string[]) {
  return runFnrhImportPrecheckins({ now: () => NOW, fnrh: fake }, only(...tenantIds));
}

async function guestRow(guestId: string) {
  const { rows } = await owner.query<{
    street: string | null;
    email: string | null;
    gender: string | null;
    name: string;
  }>('select street, email, gender, name from guest where id = $1', [guestId]);
  return rows[0]!;
}

async function audits(tenantId: string) {
  const { rows } = await owner.query<{ entity_id: string; metadata: Record<string, unknown> }>(
    `select entity_id, metadata from audit_log
      where tenant_id = $1 and action = 'guest.fnrh_precheckin_imported' order by created_at`,
    [tenantId],
  );
  return rows;
}

async function counters(tenantId: string) {
  const { rows } = await owner.query<{
    last_import_at: Date | null;
    last_import_imported: number;
    last_import_unmatched: number;
    last_import_ambiguous: number;
  }>(
    `select last_import_at, last_import_imported, last_import_unmatched, last_import_ambiguous
       from fnrh_connection where tenant_id = $1`,
    [tenantId],
  );
  return rows[0]!;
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

describe('runFnrhImportPrecheckins', () => {
  it('CPF que casa com um hóspede: preenche só o vazio e audita os campos', async () => {
    const h = await hotel('um');
    const r = await reservation(h);
    const fake = new FakeFnrh();
    fake.addPrecheckin(precheckin());

    const result = await run(fake, h.tenantId);

    expect(result).toEqual({ imported: 1, unmatched: 0, ambiguous: 0 });
    expect(fake.callsTo('listPrecheckins')[0]!.body).toEqual({
      from: '2034-03-01',
      to: '2034-03-08',
      linked: false,
    });
    const g = await guestRow(r.guestId);
    expect(g.street).toBe('Avenida Paulista');
    expect(g.gender).toBe('HOMEM');
    // O que a recepção gravou fica.
    expect(g.email).toBe('carlos@hotel.example.com');
    expect(g.name).toBe('Carlos Pereira');
    const logged = await audits(h.tenantId);
    expect(logged).toHaveLength(1);
    expect(logged[0]!.entity_id).toBe(r.guestId);
    const fields = logged[0]!.metadata.fields as string[];
    expect(logged[0]!.metadata.guestId).toBe(r.guestId);
    expect(fields).toEqual(expect.arrayContaining(['street', 'gender', 'birthDate', 'phone']));
    expect(fields).not.toContain('email');
    expect(fields).not.toContain('name');
    expect(fields).not.toContain('cpf');
    // O id do governo não é guardado em lugar nenhum.
    expect(JSON.stringify(logged)).not.toContain('GOV-H-77');
    const { rows } = await owner.query(
      'select 1 from reservation_guest where fnrh_hospede_id = $1',
      ['GOV-H-77'],
    );
    expect(rows).toHaveLength(0);

    const c = await counters(h.tenantId);
    expect(c).toMatchObject({
      last_import_imported: 1,
      last_import_unmatched: 0,
      last_import_ambiguous: 0,
    });
    expect(c.last_import_at?.toISOString()).toBe(NOW.toISOString());
  });

  it('o mesmo CPF em duas reservas: ambíguo, nada gravado', async () => {
    const h = await hotel('dois');
    const a = await reservation(h);
    const b = await reservation(h, '2034-03-04', '2034-03-06');
    const fake = new FakeFnrh();
    fake.addPrecheckin(precheckin());

    expect(await run(fake, h.tenantId)).toEqual({ imported: 0, unmatched: 0, ambiguous: 1 });
    expect((await guestRow(a.guestId)).street).toBeNull();
    expect((await guestRow(b.guestId)).street).toBeNull();
    expect(await audits(h.tenantId)).toHaveLength(0);
    expect(await counters(h.tenantId)).toMatchObject({
      last_import_imported: 0,
      last_import_unmatched: 0,
      last_import_ambiguous: 1,
    });
  });

  it('CPF desconhecido ou chegada fora da janela: sem reserva encontrada', async () => {
    const h = await hotel('nenhum');
    const late = await reservation(h, '2034-03-12', '2034-03-14');
    const fake = new FakeFnrh();
    fake.addPrecheckin(precheckin({ documento: { tipo: 'CPF', numero: '11144477735' } }));
    fake.addPrecheckin(precheckin());

    expect(await run(fake, h.tenantId)).toEqual({ imported: 0, unmatched: 2, ambiguous: 0 });
    expect((await guestRow(late.guestId)).street).toBeNull();
    expect(await counters(h.tenantId)).toMatchObject({
      last_import_imported: 0,
      last_import_unmatched: 2,
      last_import_ambiguous: 0,
    });
  });

  it('hotel sem conexão: pulado, o governo não é chamado', async () => {
    const h = await hotel('sem', { connect: false });
    await reservation(h);
    const fake = new FakeFnrh();
    fake.addPrecheckin(precheckin());

    expect(await run(fake, h.tenantId)).toEqual({ imported: 0, unmatched: 0, ambiguous: 0 });
    expect(fake.calls).toHaveLength(0);
  });

  it('governo recusa a credencial: conexão precisa reconectar, contadores ficam', async () => {
    const h = await hotel('recusa');
    await reservation(h);
    const fake = new FakeFnrh();
    fake.failNext('UNAUTHORIZED');

    expect(await run(fake, h.tenantId)).toEqual({ imported: 0, unmatched: 0, ambiguous: 0 });
    const { rows } = await owner.query<{ status: string; last_import_at: Date | null }>(
      'select status::text, last_import_at from fnrh_connection where tenant_id = $1',
      [h.tenantId],
    );
    expect(rows[0]).toEqual({ status: 'NEEDS_RECONNECT', last_import_at: null });
  });

  it('sem FNRH no servidor: nada roda', async () => {
    expect(
      await runFnrhImportPrecheckins({ now: () => NOW, fnrh: null }, only(randomUUID())),
    ).toEqual({ imported: 0, unmatched: 0, ambiguous: 0 });
  });
});
