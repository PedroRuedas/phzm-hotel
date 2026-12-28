import { randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { FakeFnrh } from '@/modules/fnrh/api/fake-client';
import { connectFnrh, disconnectFnrh } from '@/modules/fnrh/connection';
import { addCompanion, removeCompanion } from '@/modules/guests/companions';
import { getFicha, saveFicha } from '@/modules/guests/ficha';
import { issuePrecheckinLink, submitPrecheckin } from '@/modules/guests/precheckin';
import { createRoomType } from '@/modules/inventory/inventory';
import { createDeskReservation } from '@/modules/reservations/desk';
import { checkIn, checkOut } from '@/modules/reservations/lifecycle';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { db } from '@/server/db/client';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner, deleteTenantAsOwner } from '../setup/factories';

process.env.PAYMENTS_ENCRYPTION_KEY = randomBytes(32).toString('base64');

const PASSWORD = 'senha-super-segura';
/** Durante a estadia (entrada 2034-02-10, saída 2034-02-12), às 15h de São Paulo. */
const CHECK_IN_AT = new Date('2034-02-10T18:00:00.000Z');
const CHECK_OUT_AT = new Date('2034-02-12T14:00:00.000Z');
const CREDENTIAL = {
  user: 'usuario-da-api',
  key: 'chave-super-secreta-123',
  requesterCpf: '123.456.789-09',
};

let owner: pg.Client;
const tenants: string[] = [];

interface Hotel {
  tenantId: string;
  slug: string;
  /** Dono: libera a saída com saldo (pendência) e conecta a FNRH. */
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

// Slugs `hotel-frc-*` com sufixo aleatório: o banco de teste é compartilhado.
async function hotel(tag: string, { connected = true } = {}): Promise<Hotel> {
  const suffix = `frc-${tag}-${randomUUID().slice(0, 6)}`;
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
    maxOccupancy: 3,
    basePrice: 25000,
  });
  const { rows } = await owner.query<{ id: string }>(
    'select id from rate_plan where room_type_id = $1',
    [type.id],
  );
  if (connected) await connectFnrh(headers, slug, CREDENTIAL, { client: new FakeFnrh() });
  return {
    tenantId: reg.tenantId,
    slug,
    headers,
    desk: await member(reg.tenantId, `${suffix}-recepcao`, 'front_desk'),
    roomTypeId: type.id,
    ratePlanId: rows[0]!.id,
  };
}

/** Reserva CONFIRMED para 2 adultos: cabe o principal e mais um acompanhante. */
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
      },
    ],
  });
  const view = await getFicha(h.desk, h.slug, created.code);
  return { ...created, primaryId: view.guests[0]!.guestId };
}

const CPF = '529.982.247-25';

/** Ficha completa de um adulto brasileiro (pronta para a FNRH). */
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

interface SubmissionRow {
  operation: string;
  guest_id: string | null;
  status: string;
  last_error: string | null;
  idempotency_key: string;
}

async function submissions(reservationId: string): Promise<SubmissionRow[]> {
  const { rows } = await owner.query<SubmissionRow>(
    `select operation::text, guest_id, status::text, last_error, idempotency_key
       from fnrh_submission where reservation_id = $1 order by created_at, operation`,
    [reservationId],
  );
  return rows;
}

const tokenOf = (url: string) => /\/pre-checkin\/([^/?#]+)$/.exec(url)![1]!;
const ip = () => `10.78.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;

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

describe('reconcileFnrh nos pontos que chamam', () => {
  it('check-in com a ficha pronta: grava checked_in_at e um REGISTER na fila', async () => {
    const h = await hotel('pronta');
    const r = await reservation(h);
    await saveFicha(h.desk, h.slug, {
      reservationId: r.reservationId,
      guestId: r.primaryId,
      data: full,
    });
    expect(await submissions(r.reservationId)).toEqual([]);

    await checkIn(h.desk, h.slug, { reservationId: r.reservationId }, { now: () => CHECK_IN_AT });

    const { rows } = await owner.query<{ checked_in_at: Date }>(
      'select checked_in_at from reservation where id = $1',
      [r.reservationId],
    );
    expect(rows[0]!.checked_in_at.toISOString()).toBe(CHECK_IN_AT.toISOString());
    expect(await submissions(r.reservationId)).toEqual([
      {
        operation: 'REGISTER',
        guest_id: null,
        status: 'PENDING',
        last_error: null,
        idempotency_key: `${r.reservationId}:REGISTER:-`,
      },
    ]);

    // Saída antes do primeiro envio: continua um REGISTER só (vai com CHECKOUT_REALIZADO).
    await checkOut(
      h.headers,
      h.slug,
      { reservationId: r.reservationId, pendingReason: 'Acerto depois' },
      { now: () => CHECK_OUT_AT },
    );
    const out = await owner.query<{ checked_out_at: Date }>(
      'select checked_out_at from reservation where id = $1',
      [r.reservationId],
    );
    expect(out.rows[0]!.checked_out_at.toISOString()).toBe(CHECK_OUT_AT.toISOString());
    expect((await submissions(r.reservationId)).map((s) => [s.operation, s.status])).toEqual([
      ['REGISTER', 'PENDING'],
    ]);
  });

  it('ficha incompleta no check-in: REGISTER parado; salvar a ficha passa para a fila', async () => {
    const h = await hotel('incompleta');
    const r = await reservation(h);
    await checkIn(h.desk, h.slug, { reservationId: r.reservationId }, { now: () => CHECK_IN_AT });
    expect(await submissions(r.reservationId)).toMatchObject([
      { operation: 'REGISTER', status: 'BLOCKED', last_error: 'FICHA_INCOMPLETA' },
    ]);

    await saveFicha(h.desk, h.slug, {
      reservationId: r.reservationId,
      guestId: r.primaryId,
      data: full,
    });
    expect(await submissions(r.reservationId)).toMatchObject([
      { operation: 'REGISTER', status: 'PENDING', last_error: null },
    ]);
  });

  it('pré-check-in enviado depois do check-in também libera o REGISTER', async () => {
    const h = await hotel('precheckin');
    const r = await reservation(h);
    await checkIn(h.desk, h.slug, { reservationId: r.reservationId }, { now: () => CHECK_IN_AT });
    expect(await submissions(r.reservationId)).toMatchObject([{ status: 'BLOCKED' }]);

    const link = await issuePrecheckinLink(
      h.desk,
      h.slug,
      { reservationId: r.reservationId },
      CHECK_IN_AT,
    );
    await submitPrecheckin(
      tokenOf(link.url),
      { consent: true, guests: [{ slot: 0, data: full }] },
      ip(),
      CHECK_IN_AT,
    );
    expect(await submissions(r.reservationId)).toMatchObject([
      { operation: 'REGISTER', status: 'PENDING', last_error: null },
    ]);
  });

  it('acompanhante sem ficha trava o REGISTER; removê-lo destrava', async () => {
    const h = await hotel('acompanhante');
    const r = await reservation(h);
    await saveFicha(h.desk, h.slug, {
      reservationId: r.reservationId,
      guestId: r.primaryId,
      data: full,
    });
    await checkIn(h.desk, h.slug, { reservationId: r.reservationId }, { now: () => CHECK_IN_AT });
    expect(await submissions(r.reservationId)).toMatchObject([{ status: 'PENDING' }]);

    const { guestId } = await addCompanion(h.desk, h.slug, {
      reservationId: r.reservationId,
      data: { name: 'Ana Pereira' },
    });
    expect(await submissions(r.reservationId)).toMatchObject([
      { operation: 'REGISTER', status: 'BLOCKED', last_error: 'FICHA_INCOMPLETA' },
    ]);
    const view = await getFicha(h.desk, h.slug, r.code);
    expect(view.guests.map((g) => [g.values.name, g.fnrhReady])).toEqual([
      ['Carlos Pereira da Silva', true],
      ['Ana Pereira', false],
    ]);

    await removeCompanion(h.desk, h.slug, { reservationId: r.reservationId, guestId });
    expect(await submissions(r.reservationId)).toMatchObject([
      { operation: 'REGISTER', status: 'PENDING', last_error: null },
    ]);
  });

  it('ficha editada depois do REGISTER enviado não cria linha; o check-out cria o CHECKOUT', async () => {
    const h = await hotel('enviada');
    const r = await reservation(h);
    await saveFicha(h.desk, h.slug, {
      reservationId: r.reservationId,
      guestId: r.primaryId,
      data: full,
    });
    await checkIn(h.desk, h.slug, { reservationId: r.reservationId }, { now: () => CHECK_IN_AT });
    // O que o job deixa depois de enviar: REGISTER SENT e o id do hóspede no governo.
    await owner.query(
      `update fnrh_submission set status = 'SENT', sent_at = now() where reservation_id = $1`,
      [r.reservationId],
    );
    await owner.query(
      `update reservation_guest set fnrh_hospede_id = 'h-1' where reservation_id = $1 and guest_id = $2`,
      [r.reservationId, r.primaryId],
    );

    const { fields } = await saveFicha(h.desk, h.slug, {
      reservationId: r.reservationId,
      guestId: r.primaryId,
      data: { ...full, street: 'Rua Augusta' },
    });
    expect(fields).toEqual(['street']);
    expect((await submissions(r.reservationId)).map((s) => [s.operation, s.status])).toEqual([
      ['REGISTER', 'SENT'],
    ]);

    await checkOut(
      h.headers,
      h.slug,
      { reservationId: r.reservationId, pendingReason: 'Acerto depois' },
      { now: () => CHECK_OUT_AT },
    );
    expect(await submissions(r.reservationId)).toEqual([
      expect.objectContaining({ operation: 'REGISTER', status: 'SENT' }),
      {
        operation: 'CHECKOUT',
        guest_id: r.primaryId,
        status: 'PENDING',
        last_error: null,
        idempotency_key: `${r.reservationId}:CHECKOUT:${r.primaryId}`,
      },
    ]);
  });

  it('check-in sem conexão: nenhuma linha', async () => {
    const h = await hotel('sem', { connected: false });
    const r = await reservation(h);
    await saveFicha(h.desk, h.slug, {
      reservationId: r.reservationId,
      guestId: r.primaryId,
      data: full,
    });
    await checkIn(h.desk, h.slug, { reservationId: r.reservationId }, { now: () => CHECK_IN_AT });
    expect(await submissions(r.reservationId)).toEqual([]);
  });

  it('desconectar para a fila (SEM_CONEXAO); reconectar volta a PENDING', async () => {
    const h = await hotel('reconecta');
    const r = await reservation(h);
    await saveFicha(h.desk, h.slug, {
      reservationId: r.reservationId,
      guestId: r.primaryId,
      data: full,
    });
    await checkIn(h.desk, h.slug, { reservationId: r.reservationId }, { now: () => CHECK_IN_AT });
    await disconnectFnrh(h.headers, h.slug);
    expect(await submissions(r.reservationId)).toMatchObject([
      { status: 'BLOCKED', last_error: 'SEM_CONEXAO' },
    ]);

    // Sem conexão, editar a ficha não recria nada nem tira o motivo.
    await saveFicha(h.desk, h.slug, {
      reservationId: r.reservationId,
      guestId: r.primaryId,
      data: { ...full, number: '1001' },
    });
    expect(await submissions(r.reservationId)).toMatchObject([
      { status: 'BLOCKED', last_error: 'SEM_CONEXAO' },
    ]);

    await connectFnrh(h.headers, h.slug, CREDENTIAL, { client: new FakeFnrh() });
    expect(await submissions(r.reservationId)).toMatchObject([
      { operation: 'REGISTER', status: 'PENDING', last_error: null },
    ]);
  });

  it('ficha completada com a conexão caída: reconectar tira o REGISTER de FICHA_INCOMPLETA', async () => {
    const h = await hotel('ficha-caida');
    const r = await reservation(h);
    await checkIn(h.desk, h.slug, { reservationId: r.reservationId }, { now: () => CHECK_IN_AT });
    expect(await submissions(r.reservationId)).toMatchObject([
      { operation: 'REGISTER', status: 'BLOCKED', last_error: 'FICHA_INCOMPLETA' },
    ]);
    await disconnectFnrh(h.headers, h.slug);

    // Sem conexão a regra 1 não mexe na linha: ela segue parada pela ficha.
    await saveFicha(h.desk, h.slug, {
      reservationId: r.reservationId,
      guestId: r.primaryId,
      data: full,
    });
    expect(await submissions(r.reservationId)).toMatchObject([
      { operation: 'REGISTER', status: 'BLOCKED', last_error: 'FICHA_INCOMPLETA' },
    ]);

    await connectFnrh(h.headers, h.slug, CREDENTIAL, { client: new FakeFnrh() });
    expect(await submissions(r.reservationId)).toMatchObject([
      { operation: 'REGISTER', status: 'PENDING', last_error: null },
    ]);
  });

  it('linha que o job mudou no meio do reconcile fica como o job deixou', async () => {
    const h = await hotel('corrida');
    const r = await reservation(h);
    await saveFicha(h.desk, h.slug, {
      reservationId: r.reservationId,
      guestId: r.primaryId,
      data: full,
    });
    await checkIn(h.desk, h.slug, { reservationId: r.reservationId }, { now: () => CHECK_IN_AT });
    expect(await submissions(r.reservationId)).toMatchObject([{ status: 'PENDING' }]);

    // O "job" segura a linha do REGISTER; o reconcile lê PENDING e espera para gravar BLOCKED.
    const job = new pg.Client(ownerUrl());
    await job.connect();
    try {
      await job.query('begin');
      const { rows } = await job.query<{ pid: number }>(
        `select pg_backend_pid() as pid from fnrh_submission
          where reservation_id = $1 for update`,
        [r.reservationId],
      );
      const jobPid = rows[0]!.pid;
      const adding = addCompanion(h.desk, h.slug, {
        reservationId: r.reservationId,
        data: { name: 'Ana Pereira' },
      });
      for (let i = 0; i < 100; i += 1) {
        const waiting = await owner.query<{ n: number }>(
          `select count(*)::int as n from pg_stat_activity
            where wait_event_type = 'Lock' and $1 = any(pg_blocking_pids(pid))`,
          [jobPid],
        );
        if (waiting.rows[0]!.n > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await job.query(
        `update fnrh_submission set status = 'PROCESSING' where reservation_id = $1`,
        [r.reservationId],
      );
      await job.query('commit');
      await adding;
    } finally {
      await job.end();
    }
    expect(await submissions(r.reservationId)).toMatchObject([
      { operation: 'REGISTER', status: 'PROCESSING' },
    ]);
  });

  it('principal sem linha em reservation_guest: ganha a linha e não vira ADD_GUEST depois do REGISTER', async () => {
    const h = await hotel('sem-linha');
    const r = await reservation(h);
    await saveFicha(h.desk, h.slug, {
      reservationId: r.reservationId,
      guestId: r.primaryId,
      data: full,
    });
    // Como uma reserva inserida por SQL cru: sem a linha do principal.
    await owner.query('delete from reservation_guest where reservation_id = $1', [r.reservationId]);

    await checkIn(h.desk, h.slug, { reservationId: r.reservationId }, { now: () => CHECK_IN_AT });
    const links = await owner.query<{ guest_id: string; is_primary: boolean }>(
      'select guest_id, is_primary from reservation_guest where reservation_id = $1',
      [r.reservationId],
    );
    expect(links.rows).toEqual([{ guest_id: r.primaryId, is_primary: true }]);

    // O que o job deixa depois de enviar: REGISTER SENT e o id do principal no governo.
    await owner.query(
      `update fnrh_submission set status = 'SENT', sent_at = now() where reservation_id = $1`,
      [r.reservationId],
    );
    await owner.query(
      `update reservation_guest set fnrh_hospede_id = 'h-1' where reservation_id = $1 and guest_id = $2`,
      [r.reservationId, r.primaryId],
    );
    await saveFicha(h.desk, h.slug, {
      reservationId: r.reservationId,
      guestId: r.primaryId,
      data: { ...full, street: 'Rua Augusta' },
    });
    expect((await submissions(r.reservationId)).map((s) => [s.operation, s.status])).toEqual([
      ['REGISTER', 'SENT'],
    ]);
  });
});
