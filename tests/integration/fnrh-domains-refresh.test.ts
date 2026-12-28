import { randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { FakeFnrh } from '@/modules/fnrh/api/fake-client';
import { connectFnrh } from '@/modules/fnrh/connection';
import { getFicha, saveFicha } from '@/modules/guests/ficha';
import { createRoomType } from '@/modules/inventory/inventory';
import { createDeskReservation } from '@/modules/reservations/desk';
import { checkIn } from '@/modules/reservations/lifecycle';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { db } from '@/server/db/client';
import { closeOwner, ownerQuery, type OwnerQuery } from '@/server/db/owner';
import { runFnrhDomainsRefresh } from '@/worker/jobs/fnrh-domains-refresh';

import { signInHeaders } from '../setup/auth';
import { appUrl, ownerUrl } from '../setup/db';
import { createRoomAsOwner, deleteTenantAsOwner } from '../setup/factories';

process.env.PAYMENTS_ENCRYPTION_KEY = randomBytes(32).toString('base64');

const PASSWORD = 'senha-super-segura';
const CHECK_IN_AT = new Date('2034-02-10T18:00:00.000Z');
const NOW = new Date('2034-02-10T08:00:00.000Z');

let owner: pg.Client;
let app: pg.Client;
const tenants: string[] = [];
/** A tabela é global: o teste guarda e devolve o estado de antes. */
let snapshot: { domain: string; code: string; label: string; active: boolean; fetched_at: Date }[];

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

// Slugs `hotel-fdr-*` com sufixo aleatório: o banco de teste é compartilhado.
async function hotel(tag: string, user: string): Promise<Hotel> {
  const suffix = `fdr-${tag}-${randomUUID().slice(0, 6)}`;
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
  await connectFnrh(
    headers,
    slug,
    { user, key: 'chave-super-secreta-123', requesterCpf: '123.456.789-09' },
    { client: new FakeFnrh() },
  );
  return {
    tenantId: reg.tenantId,
    slug,
    headers,
    desk: await member(reg.tenantId, `${suffix}-recepcao`, 'front_desk'),
    roomTypeId: type.id,
    ratePlanId: rows[0]!.id,
  };
}

/**
 * O `ownerQuery()` de verdade (o mesmo Prisma do worker) para a escrita em `fnrh_domain`; a
 * descoberta dos hotéis devolve só os deste teste (os outros arquivos rodam no mesmo banco).
 */
function ownerFor(...tenantIds: string[]): OwnerQuery {
  const real = ownerQuery();
  return {
    async query<R extends Record<string, unknown>>(text: string, values: unknown[] = []) {
      if (/from tenant/i.test(text)) {
        return { rows: tenantIds.map((id) => ({ id })) as unknown as R[] };
      }
      return real.query<R>(text, values);
    },
  };
}

async function domainRows(domain: string) {
  const { rows } = await owner.query<{ code: string; active: boolean; fetched_at: Date }>(
    'select code, active, fetched_at from fnrh_domain where domain = $1 order by code',
    [domain],
  );
  return new Map(rows.map((r) => [r.code, r]));
}

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
  app = new pg.Client(appUrl());
  await app.connect();
  snapshot = (await owner.query('select domain, code, label, active, fetched_at from fnrh_domain'))
    .rows;
});

afterEach(async () => {
  // Devolve a tabela global ao estado de antes (outros arquivos conferem a semente).
  await owner.query('delete from fnrh_domain');
  for (const r of snapshot) {
    await owner.query(
      `insert into fnrh_domain (domain, code, label, active, fetched_at) values ($1, $2, $3, $4, $5)`,
      [r.domain, r.code, r.label, r.active, r.fetched_at],
    );
  }
});

afterAll(async () => {
  for (const id of tenants) await deleteTenantAsOwner(owner, id);
  await app.end();
  await owner.end();
  await closeOwner();
  await db.$disconnect();
});

describe('runFnrhDomainsRefresh', () => {
  it('código que sumiu fica inativo (nunca apagado); os outros ganham fetched_at', async () => {
    const h = await hotel('sumiu', 'usuario-a');
    const fake = new FakeFnrh();
    fake.domains['fnrh/meios_transporte'] = fake.domains['fnrh/meios_transporte'].filter(
      (o) => o.id !== 'BICICLETA',
    );
    fake.domains['pessoas/generos'] = [
      ...fake.domains['pessoas/generos'],
      { id: 'NAOBINARIO', label: 'Não binário' },
    ];

    const result = await runFnrhDomainsRefresh(
      { now: () => NOW, fnrh: fake },
      ownerFor(h.tenantId),
    );

    expect(result.deactivated).toBe(1);
    expect(result.upserted).toBeGreaterThan(40);
    const transport = await domainRows('fnrh/meios_transporte');
    expect(transport.get('BICICLETA')).toMatchObject({ active: false });
    expect(transport.get('BICICLETA')!.fetched_at.toISOString()).not.toBe(NOW.toISOString());
    expect(transport.get('AVIAO')).toMatchObject({ active: true });
    expect(transport.get('AVIAO')!.fetched_at.toISOString()).toBe(NOW.toISOString());
    const genders = await domainRows('pessoas/generos');
    expect(genders.get('NAOBINARIO')).toMatchObject({ active: true });
    expect(fake.callsTo('listDomain')).toHaveLength(9);
    expect(new Set(fake.callsTo('listDomain').map((c) => c.user))).toEqual(new Set(['usuario-a']));
  });

  it('erro no primeiro hotel: usa a credencial do próximo', async () => {
    const a = await hotel('primeiro', 'usuario-1');
    const b = await hotel('segundo', 'usuario-2');
    const [first, second] = [a, b].sort((x, y) => (x.tenantId < y.tenantId ? -1 : 1));
    const fake = new FakeFnrh();
    fake.failNext('UNAVAILABLE');

    // A descoberta real vem `order by id`.
    await runFnrhDomainsRefresh(
      { now: () => NOW, fnrh: fake },
      ownerFor(first!.tenantId, second!.tenantId),
    );

    const calls = fake.callsTo('listDomain');
    const userOf = (t: Hotel) => (t === a ? 'usuario-1' : 'usuario-2');
    expect(calls[0]!.user).toBe(userOf(first!));
    expect(calls.slice(1)).toHaveLength(9);
    expect(new Set(calls.slice(1).map((c) => c.user))).toEqual(new Set([userOf(second!)]));
  });

  it('lista vazia do governo não desativa o domínio', async () => {
    const h = await hotel('vazia', 'usuario-v');
    const fake = new FakeFnrh();
    fake.domains['pessoas/racas'] = [];

    const result = await runFnrhDomainsRefresh(
      { now: () => NOW, fnrh: fake },
      ownerFor(h.tenantId),
    );

    expect(result.deactivated).toBe(0);
    const racas = await domainRows('pessoas/racas');
    expect([...racas.values()].every((r) => r.active)).toBe(true);
  });

  it('código que volta a valer destrava as linhas FICHA_INCOMPLETA', async () => {
    const h = await hotel('volta', 'usuario-r');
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
          children: 0,
        },
      ],
    });
    const guestId = (await getFicha(h.desk, h.slug, created.code)).guests[0]!.guestId;
    await saveFicha(h.desk, h.slug, {
      reservationId: created.reservationId,
      guestId,
      data: {
        name: 'Carlos Pereira da Silva',
        phone: '+5511987654321',
        nationalityCountry: 'BR',
        residenceCountry: 'BR',
        gender: 'HOMEM',
        birthDate: '1985-03-20',
        cpf: '529.982.247-25',
        zipCode: '01310-100',
        street: 'Avenida Paulista',
        number: '1000',
        district: 'Bela Vista',
        cityCode: '3550308',
        cityName: 'São Paulo',
        state: 'SP',
        travelReason: 'LAZER_FERIAS',
        transportMode: 'BICICLETA',
      },
    });
    await checkIn(
      h.desk,
      h.slug,
      { reservationId: created.reservationId },
      { now: () => CHECK_IN_AT },
    );
    // O governo tirou a bicicleta da lista e a linha travou por ficha incompleta.
    await owner.query(
      `update fnrh_domain set active = false
        where domain = 'fnrh/meios_transporte' and code = 'BICICLETA'`,
    );
    await owner.query(
      `update fnrh_submission set status = 'BLOCKED', last_error = 'FICHA_INCOMPLETA'
        where reservation_id = $1`,
      [created.reservationId],
    );

    await runFnrhDomainsRefresh({ now: () => NOW, fnrh: new FakeFnrh() }, ownerFor(h.tenantId));

    const { rows } = await owner.query<{ status: string; last_error: string | null }>(
      'select status::text, last_error from fnrh_submission where reservation_id = $1',
      [created.reservationId],
    );
    expect(rows).toEqual([{ status: 'PENDING', last_error: null }]);
  });

  it('o app não grava em fnrh_domain: só o owner (o job) faz o upsert', async () => {
    await expect(
      app.query(
        `insert into fnrh_domain (domain, code, label, active, fetched_at)
         values ('fnrh/meios_transporte', 'AVIAO', 'Avião', true, now())
         on conflict (domain, code) do update set active = excluded.active`,
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('sem FNRH no servidor ou sem hotel conectado: nada roda', async () => {
    expect(
      await runFnrhDomainsRefresh({ now: () => NOW, fnrh: null }, ownerFor(randomUUID())),
    ).toEqual({ upserted: 0, deactivated: 0 });
    const fake = new FakeFnrh();
    expect(
      await runFnrhDomainsRefresh({ now: () => NOW, fnrh: fake }, ownerFor(randomUUID())),
    ).toEqual({ upserted: 0, deactivated: 0 });
    expect(fake.calls).toHaveLength(0);
  });
});
