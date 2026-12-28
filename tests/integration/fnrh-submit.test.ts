import { randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { FnrhCredential, RegisterBody } from '@/modules/fnrh/api/client';
import { FakeFnrh } from '@/modules/fnrh/api/fake-client';
import { connectFnrh, disconnectFnrh } from '@/modules/fnrh/connection';
import { fnrhRetryDelayMs, loadRegisterInput } from '@/modules/fnrh/submit';
import { addCompanion } from '@/modules/guests/companions';
import { getFicha, saveFicha } from '@/modules/guests/ficha';
import { saveSensitive } from '@/modules/guests/sensitive';
import { createRoomType } from '@/modules/inventory/inventory';
import { createDeskReservation } from '@/modules/reservations/desk';
import { checkIn, checkOut } from '@/modules/reservations/lifecycle';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { db } from '@/server/db/client';
import type { OwnerQuery } from '@/server/db/owner';
import { withTenant } from '@/server/db/tenant';
import { runFnrhSubmit } from '@/worker/jobs/fnrh-submit';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner, deleteTenantAsOwner } from '../setup/factories';

// O alerta do UNAUTHORIZED vai direto ao SDK: o teste confere o evento exato.
const { captureException } = vi.hoisted(() => ({ captureException: vi.fn() }));
vi.mock('@sentry/node', () => ({ captureException, init: vi.fn(), flush: vi.fn() }));

process.env.PAYMENTS_ENCRYPTION_KEY = randomBytes(32).toString('base64');

const PASSWORD = 'senha-super-segura';
/** Durante a estadia (entrada 2034-02-10, saída 2034-02-12). */
const CHECK_IN_AT = new Date('2034-02-10T18:00:00.000Z');
const RUN_AT = new Date('2034-02-10T18:05:00.000Z');
const CHECK_OUT_AT = new Date('2034-02-12T14:00:00.000Z');
const AFTER_OUT = new Date('2034-02-12T14:05:00.000Z');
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
  /** Dono: libera a saída com saldo e conecta a FNRH. */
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

// Slugs `hotel-fsb-*` com sufixo aleatório: o banco de teste é compartilhado.
async function hotel(tag: string): Promise<Hotel> {
  const suffix = `fsb-${tag}-${randomUUID().slice(0, 6)}`;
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
  await connectFnrh(headers, slug, CREDENTIAL, { client: new FakeFnrh() });
  return {
    tenantId: reg.tenantId,
    slug,
    headers,
    desk: await member(reg.tenantId, `${suffix}-recepcao`, 'front_desk'),
    roomTypeId: type.id,
    ratePlanId: rows[0]!.id,
  };
}

async function reservation(h: Hotel, { adults = 2, children = 0 } = {}) {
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
  const view = await getFicha(h.desk, h.slug, created.code);
  return { ...created, primaryId: view.guests[0]!.guestId };
}

const CPF = '529.982.247-25';
const CPF_ANA = '111.444.777-35';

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

/** Menor sem documento próprio (vai com o documento do responsável). */
const minor = {
  name: 'Lia Pereira',
  phone: '+5511987654322',
  nationalityCountry: 'BR',
  residenceCountry: 'BR',
  gender: 'MULHER',
  birthDate: '2026-05-01',
  zipCode: '01310-100',
  street: 'Avenida Paulista',
  number: '1000',
  district: 'Bela Vista',
  cityCode: '3550308',
  cityName: 'São Paulo',
  state: 'SP',
};

/** Hóspede pronto e check-in feito: um REGISTER na fila. */
async function checkedIn(h: Hotel, opts: { adults?: number; children?: number } = {}) {
  const r = await reservation(h, opts);
  await saveFicha(h.desk, h.slug, {
    reservationId: r.reservationId,
    guestId: r.primaryId,
    data: full,
  });
  await checkIn(h.desk, h.slug, { reservationId: r.reservationId }, { now: () => CHECK_IN_AT });
  return r;
}

/** Só os hotéis deste arquivo: os outros arquivos rodam no mesmo banco. */
function only(...tenantIds: string[]): OwnerQuery {
  return {
    async query<R extends Record<string, unknown>>() {
      return { rows: tenantIds.map((id) => ({ id })) as unknown as R[] };
    },
  };
}

function run(h: Hotel, fake: FakeFnrh, now: Date = RUN_AT) {
  return runFnrhSubmit({ now: () => now, fnrh: fake }, only(h.tenantId));
}

interface SubmissionRow {
  id: string;
  operation: string;
  guest_id: string | null;
  status: string;
  last_error: string | null;
  attempts: number;
  next_attempt_at: Date;
  fnrh_id: string | null;
  sent_at: Date | null;
}

async function submissions(reservationId: string): Promise<SubmissionRow[]> {
  const { rows } = await owner.query<SubmissionRow>(
    `select id, operation::text, guest_id, status::text, last_error, attempts, next_attempt_at,
            fnrh_id, sent_at
       from fnrh_submission where reservation_id = $1 order by created_at, operation`,
    [reservationId],
  );
  return rows;
}

async function hospedeIds(reservationId: string): Promise<Map<string, string | null>> {
  const { rows } = await owner.query<{ guest_id: string; fnrh_hospede_id: string | null }>(
    'select guest_id, fnrh_hospede_id from reservation_guest where reservation_id = $1',
    [reservationId],
  );
  return new Map(rows.map((r) => [r.guest_id, r.fnrh_hospede_id]));
}

async function audits(tenantId: string, action: string) {
  const { rows } = await owner.query<{ actor_user_id: string | null; metadata: unknown }>(
    `select actor_user_id, metadata from audit_log
      where tenant_id = $1 and action = $2 order by created_at`,
    [tenantId, action],
  );
  return rows;
}

function registerBody(fake: FakeFnrh, index = 0): RegisterBody {
  return fake.callsTo('registerStay')[index]!.body as RegisterBody;
}

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterEach(() => {
  captureException.mockClear();
});

afterAll(async () => {
  for (const id of tenants) await deleteTenantAsOwner(owner, id);
  await owner.end();
  await db.$disconnect();
});

describe('fnrhRetryDelayMs', () => {
  it('1 min, 5 min, 15 min, 1 h, 6 h, 24 h; depois desiste', () => {
    expect([1, 2, 3, 4, 5, 6, 7].map(fnrhRetryDelayMs)).toEqual([
      60_000,
      300_000,
      900_000,
      3_600_000,
      21_600_000,
      86_400_000,
      null,
    ]);
    expect(fnrhRetryDelayMs(0)).toBeNull();
  });
});

describe('loadRegisterInput', () => {
  it('abre CPF, documento e o documento do responsável; hasSensitive só com a linha', async () => {
    const h = await hotel('load');
    const r = await reservation(h, { adults: 2, children: 1 });
    await saveFicha(h.desk, h.slug, {
      reservationId: r.reservationId,
      guestId: r.primaryId,
      data: full,
    });
    const john = await addCompanion(h.desk, h.slug, {
      reservationId: r.reservationId,
      data: {
        name: 'John Smith',
        email: 'john.smith@example.com',
        nationalityCountry: 'US',
        residenceCountry: 'US',
        gender: 'HOMEM',
        birthDate: '1980-01-02',
        documentType: 'PASSAPORTE',
        documentNumber: 'AB123456',
      },
    });
    const lia = await addCompanion(h.desk, h.slug, {
      reservationId: r.reservationId,
      guardianGuestId: r.primaryId,
      data: minor,
    });

    const load = () =>
      withTenant(h.tenantId, (tx) => loadRegisterInput(tx, h.tenantId, r.reservationId));
    const input = await load();
    const byId = new Map(input.guests.map((g) => [g.guestId, g]));
    expect(byId.get(r.primaryId)).toMatchObject({
      isPrimary: true,
      ready: true,
      input: { cpf: '52998224725', uf: 'SP', cityCode: '3550308' },
    });
    expect(byId.get(john.guestId)).toMatchObject({
      isPrimary: false,
      ready: true,
      input: { cpf: null, documentType: 'PASSAPORTE', documentNumber: 'AB123456' },
      sensitive: null,
    });
    expect(byId.get(lia.guestId)).toMatchObject({
      ready: true,
      guardian: { documentNumber: '52998224725', documentType: 'CPF' },
    });
    expect(input.reservation).toMatchObject({
      code: r.code,
      checkedInAt: expect.any(Date),
      checkedOutAt: null,
      travelReason: 'LAZER_FERIAS',
    });
    expect(input.hasSensitive).toBe(false);

    await saveSensitive(h.headers, h.slug, {
      reservationId: r.reservationId,
      guestId: john.guestId,
      guestAsked: true,
      data: { race: 'BRANCA', disability: 'NAO' },
    });
    const withSensitive = await load();
    expect(withSensitive.hasSensitive).toBe(true);
    expect(withSensitive.guests.find((g) => g.guestId === john.guestId)!.sensitive).toEqual({
      race: 'BRANCA',
      disability: 'NAO',
      disabilityType: null,
    });

    // Excluído do envio, os dados sensíveis dele não contam.
    await owner.query(
      `update reservation_guest set fnrh_excluded_at = now(), fnrh_excluded_reason = 'teste'
        where reservation_id = $1 and guest_id = $2`,
      [r.reservationId, john.guestId],
    );
    expect((await load()).hasSensitive).toBe(false);
  });
});

describe('job fnrh.submit', () => {
  it('check-in → SENT com os ids da reserva e dos hóspedes; o excluído fica fora do corpo', async () => {
    const h = await hotel('envio');
    const r = await reservation(h, { adults: 2, children: 1 });
    await saveFicha(h.desk, h.slug, {
      reservationId: r.reservationId,
      guestId: r.primaryId,
      data: full,
    });
    const ana = await addCompanion(h.desk, h.slug, {
      reservationId: r.reservationId,
      data: { ...full, name: 'Ana Pereira', cpf: CPF_ANA, email: 'ana.pereira@example.com' },
    });
    const bruno = await addCompanion(h.desk, h.slug, {
      reservationId: r.reservationId,
      data: { name: 'Bruno Sem Ficha' },
    });
    await owner.query(
      `update reservation_guest set fnrh_excluded_at = now(), fnrh_excluded_reason = 'teste'
        where reservation_id = $1 and guest_id = $2`,
      [r.reservationId, bruno.guestId],
    );
    await checkIn(h.desk, h.slug, { reservationId: r.reservationId }, { now: () => CHECK_IN_AT });

    const fake = new FakeFnrh();
    expect(await run(h, fake)).toEqual({ sent: 1, failed: 0, blocked: 0 });

    const [register] = await submissions(r.reservationId);
    const reservaId = fake.registered.get(r.code)!.reservaId;
    expect(register).toMatchObject({ operation: 'REGISTER', status: 'SENT', fnrh_id: reservaId });
    expect(register!.sent_at!.toISOString()).toBe(RUN_AT.toISOString());
    const { rows } = await owner.query<{ fnrh_reserva_id: string }>(
      'select fnrh_reserva_id from reservation where id = $1',
      [r.reservationId],
    );
    expect(rows[0]!.fnrh_reserva_id).toBe(reservaId);

    const ids = await hospedeIds(r.reservationId);
    const registered = fake.registered.get(r.code)!.hospedes;
    expect(ids.get(r.primaryId)).toBe(registered.find((x) => x.isPrincipal)!.hospedeId);
    expect(ids.get(ana.guestId)).toBe(
      registered.find((x) => x.numeroDocumento === '11144477735')!.hospedeId,
    );
    expect(ids.get(bruno.guestId)).toBeNull();

    const body = registerBody(fake);
    expect(body.dados_hospede.map((d) => d.dados_pessoais.nome)).toEqual([
      'Carlos Pereira da Silva',
      'Ana Pereira',
    ]);
    expect(body.dados_hospede.map((d) => d.is_principal)).toEqual([true, false]);
    expect(body.dados_hospede[0]).toMatchObject({
      situacao_hospede: 'CHECKIN_REALIZADO',
      check_in_em: CHECK_IN_AT.toISOString(),
    });
    expect(body.reserva).toMatchObject({ numero_reserva: r.code, quantidade_hospede_adulto: 2 });
    expect(fake.callsTo('registerStay')[0]!.user).toBe(CREDENTIAL.user);

    const submitted = await audits(h.tenantId, 'fnrh.submitted');
    expect(submitted).toEqual([
      {
        actor_user_id: null,
        metadata: { submissionId: register!.id, operation: 'REGISTER', hasSensitive: false },
      },
    ]);

    // Nada mais a enviar: a segunda passada não chama o governo.
    await run(h, fake, new Date(RUN_AT.getTime() + 60_000));
    expect(fake.callsTo('registerStay')).toHaveLength(1);
  });

  it('acompanhante cadastrado depois do registro: ADD_GUEST inclui e faz o check-in dele', async () => {
    const h = await hotel('add');
    const r = await checkedIn(h);
    const fake = new FakeFnrh();
    await run(h, fake);

    const ana = await addCompanion(
      h.desk,
      h.slug,
      {
        reservationId: r.reservationId,
        data: { ...full, name: 'Ana Pereira', cpf: CPF_ANA, email: 'ana.pereira@example.com' },
      },
      RUN_AT,
    );
    expect((await submissions(r.reservationId)).map((s) => [s.operation, s.status])).toEqual([
      ['REGISTER', 'SENT'],
      ['ADD_GUEST', 'PENDING'],
    ]);
    await run(h, fake, new Date(RUN_AT.getTime() + 60_000));

    const reservaId = fake.registered.get(r.code)!.reservaId;
    const added = fake.callsTo('addGuest');
    expect(added).toHaveLength(1);
    expect(added[0]!.target).toBe(reservaId);
    const hospedeId = (await hospedeIds(r.reservationId)).get(ana.guestId)!;
    expect(hospedeId).toBeTruthy();
    expect(fake.callsTo('checkinGuest')).toEqual([
      expect.objectContaining({ target: hospedeId, at: CHECK_IN_AT }),
    ]);
    expect((await submissions(r.reservationId))[1]).toMatchObject({
      operation: 'ADD_GUEST',
      status: 'SENT',
      fnrh_id: hospedeId,
    });
  });

  it('menor sem documento: o PATCH falha depois do POST e a nova tentativa não inclui de novo', async () => {
    const h = await hotel('menor');
    const r = await checkedIn(h, { adults: 1, children: 1 });
    await run(h, new FakeFnrh());
    const lia = await addCompanion(
      h.desk,
      h.slug,
      { reservationId: r.reservationId, guardianGuestId: r.primaryId, data: minor },
      RUN_AT,
    );

    // O check-in do hóspede incluído falha uma vez (governo fora do ar entre o POST e o PATCH).
    class PatchFails extends FakeFnrh {
      failed = false;
      override async checkinGuest(cred: FnrhCredential, hospedeId: string, at: Date) {
        if (!this.failed) {
          this.failed = true;
          this.failNext('UNAVAILABLE');
        }
        return super.checkinGuest(cred, hospedeId, at);
      }
    }
    const fake = new PatchFails(100);
    await run(h, fake, new Date(RUN_AT.getTime() + 60_000));
    expect(fake.callsTo('addGuest')).toHaveLength(1);
    // O id que o POST devolveu (o alvo do PATCH que falhou) já está na linha.
    const included = fake.callsTo('checkinGuest')[0]!.target;
    expect(included).toMatch(/^FAKE-H-/);
    expect((await submissions(r.reservationId))[1]).toMatchObject({
      operation: 'ADD_GUEST',
      status: 'PENDING',
      attempts: 1,
      last_error: 'FNRH_503',
      fnrh_id: included,
    });

    await run(h, fake, new Date(RUN_AT.getTime() + 180_000));
    expect(fake.callsTo('addGuest')).toHaveLength(1);
    expect(fake.callsTo('checkinGuest').map((c) => c.target)).toEqual([included, included]);
    expect((await submissions(r.reservationId))[1]).toMatchObject({
      operation: 'ADD_GUEST',
      status: 'SENT',
      fnrh_id: included,
    });
    expect((await hospedeIds(r.reservationId)).get(lia.guestId)).toBe(included);
  });

  it('check-out repetido (409) conta como feito: SENT, não nova tentativa', async () => {
    const h = await hotel('saida409');
    const r = await checkedIn(h);
    const fake = new FakeFnrh();
    await run(h, fake);
    await checkOut(
      h.headers,
      h.slug,
      { reservationId: r.reservationId, pendingReason: 'Acerto depois' },
      { now: () => CHECK_OUT_AT },
    );
    fake.failNext('CONFLICT');
    expect(await run(h, fake, AFTER_OUT)).toEqual({ sent: 1, failed: 0, blocked: 0 });
    expect(fake.callsTo('checkoutGuest')).toHaveLength(1);
    expect((await submissions(r.reservationId)).map((s) => [s.operation, s.status])).toEqual([
      ['REGISTER', 'SENT'],
      ['CHECKOUT', 'SENT'],
    ]);
  });

  it('sem conexão: a linha presa que volta a PENDING para como BLOCKED com o motivo', async () => {
    const h = await hotel('semconexao');
    const r = await checkedIn(h);
    const later = new Date(RUN_AT.getTime() + 3_600_000);
    await owner.query(
      `update fnrh_submission set status = 'PROCESSING', updated_at = $2 where reservation_id = $1`,
      [r.reservationId, new Date(later.getTime() - 11 * 60_000)],
    );
    await disconnectFnrh(h.headers, h.slug);
    const fake = new FakeFnrh();
    await run(h, fake, later);
    expect(fake.calls).toEqual([]);
    expect(await submissions(r.reservationId)).toMatchObject([
      { operation: 'REGISTER', status: 'BLOCKED', last_error: 'SEM_CONEXAO' },
    ]);

    // Conexão recusada com uma linha PENDING (nova tentativa gravada com a conexão caindo).
    const h2 = await hotel('recusada2');
    const r2 = await checkedIn(h2);
    await owner.query(
      `update fnrh_connection set status = 'NEEDS_RECONNECT' where tenant_id = $1`,
      [h2.tenantId],
    );
    await run(h2, fake, later);
    expect(fake.calls).toEqual([]);
    expect(await submissions(r2.reservationId)).toMatchObject([
      { operation: 'REGISTER', status: 'BLOCKED', last_error: 'CONEXAO_RECUSADA' },
    ]);
  });

  it('check-out com o REGISTER enviado: CHECKOUT com a hora gravada na saída', async () => {
    const h = await hotel('checkout');
    const r = await checkedIn(h);
    const fake = new FakeFnrh();
    await run(h, fake);
    await checkOut(
      h.headers,
      h.slug,
      { reservationId: r.reservationId, pendingReason: 'Acerto depois' },
      { now: () => CHECK_OUT_AT },
    );

    await run(h, fake, AFTER_OUT);
    const hospedeId = (await hospedeIds(r.reservationId)).get(r.primaryId);
    const calls = fake.callsTo('checkoutGuest');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.target).toBe(hospedeId);
    expect(calls[0]!.at!.toISOString()).toBe(CHECK_OUT_AT.toISOString());
    expect((await submissions(r.reservationId)).map((s) => [s.operation, s.status])).toEqual([
      ['REGISTER', 'SENT'],
      ['CHECKOUT', 'SENT'],
    ]);
    const { rows } = await owner.query<{ fnrh_checked_out_at: Date }>(
      'select fnrh_checked_out_at from reservation_guest where reservation_id = $1 and guest_id = $2',
      [r.reservationId, r.primaryId],
    );
    expect(rows[0]!.fnrh_checked_out_at.toISOString()).toBe(CHECK_OUT_AT.toISOString());
  });

  it('saída antes da primeira passada: um REGISTER com CHECKOUT_REALIZADO e nenhum CHECKOUT', async () => {
    const h = await hotel('saiu');
    const r = await checkedIn(h);
    await checkOut(
      h.headers,
      h.slug,
      { reservationId: r.reservationId, pendingReason: 'Acerto depois' },
      { now: () => CHECK_OUT_AT },
    );
    const fake = new FakeFnrh();
    await run(h, fake, AFTER_OUT);

    expect(registerBody(fake).dados_hospede[0]).toMatchObject({
      situacao_hospede: 'CHECKOUT_REALIZADO',
      check_in_em: CHECK_IN_AT.toISOString(),
      check_out_em: CHECK_OUT_AT.toISOString(),
    });
    expect((await submissions(r.reservationId)).map((s) => [s.operation, s.status])).toEqual([
      ['REGISTER', 'SENT'],
    ]);
    expect(fake.callsTo('checkoutGuest')).toEqual([]);
    const { rows } = await owner.query<{ fnrh_checked_out_at: Date }>(
      'select fnrh_checked_out_at from reservation_guest where reservation_id = $1 and guest_id = $2',
      [r.reservationId, r.primaryId],
    );
    expect(rows[0]!.fnrh_checked_out_at.toISOString()).toBe(CHECK_OUT_AT.toISOString());
  });

  it('saída com o REGISTER em voo: depois do SENT a linha CHECKOUT existe', async () => {
    const h = await hotel('voo');
    const r = await checkedIn(h);
    // O check-out acontece durante a chamada ao governo (fora de transação).
    class InFlight extends FakeFnrh {
      override async registerStay(cred: FnrhCredential, body: RegisterBody) {
        await checkOut(
          h.headers,
          h.slug,
          { reservationId: r.reservationId, pendingReason: 'Acerto depois' },
          { now: () => CHECK_OUT_AT },
        );
        return super.registerStay(cred, body);
      }
    }
    const fake = new InFlight();
    await run(h, fake);

    expect(registerBody(fake).dados_hospede[0]!.situacao_hospede).toBe('CHECKIN_REALIZADO');
    expect(await submissions(r.reservationId)).toMatchObject([
      { operation: 'REGISTER', status: 'SENT' },
      { operation: 'CHECKOUT', guest_id: r.primaryId, status: 'PENDING' },
    ]);
  });

  it('PROCESSING preso há mais de 10 min volta e o CONFLICT guarda os mesmos ids', async () => {
    const h = await hotel('preso');
    const r = await checkedIn(h);
    const fake = new FakeFnrh();
    await run(h, fake);
    const reservaId = fake.registered.get(r.code)!.reservaId;
    const hospedeId = (await hospedeIds(r.reservationId)).get(r.primaryId);

    // O worker caiu depois do POST: a linha ficou PROCESSING e nada foi gravado.
    const later = new Date(RUN_AT.getTime() + 3_600_000);
    const stuck = async (minutes: number) => {
      await owner.query(
        `update fnrh_submission
            set status = 'PROCESSING', sent_at = null, fnrh_id = null, updated_at = $2
          where reservation_id = $1`,
        [r.reservationId, new Date(later.getTime() - minutes * 60_000)],
      );
      await owner.query('update reservation set fnrh_reserva_id = null where id = $1', [
        r.reservationId,
      ]);
      await owner.query(
        'update reservation_guest set fnrh_hospede_id = null where reservation_id = $1',
        [r.reservationId],
      );
    };

    await stuck(5);
    await run(h, fake, later);
    expect(fake.callsTo('registerStay')).toHaveLength(1);
    expect(await submissions(r.reservationId)).toMatchObject([{ status: 'PROCESSING' }]);

    await stuck(11);
    await run(h, fake, later);
    expect(fake.callsTo('registerStay')).toHaveLength(2);
    expect(fake.callsTo('findReservation')).toHaveLength(1);
    expect(await submissions(r.reservationId)).toMatchObject([
      { operation: 'REGISTER', status: 'SENT', fnrh_id: reservaId },
    ]);
    const { rows } = await owner.query<{ fnrh_reserva_id: string }>(
      'select fnrh_reserva_id from reservation where id = $1',
      [r.reservationId],
    );
    expect(rows[0]!.fnrh_reserva_id).toBe(reservaId);
    expect((await hospedeIds(r.reservationId)).get(r.primaryId)).toBe(hospedeId);
  });

  it('governo fora do ar: volta à fila em 1 min; a 7ª falha vira FAILED', async () => {
    const h = await hotel('fora');
    const r = await checkedIn(h);
    const fake = new FakeFnrh();
    fake.failNext('UNAVAILABLE');
    await run(h, fake);
    const [row] = await submissions(r.reservationId);
    expect(row).toMatchObject({ status: 'PENDING', attempts: 1, last_error: 'FNRH_503' });
    expect(row!.next_attempt_at.toISOString()).toBe(
      new Date(RUN_AT.getTime() + 60_000).toISOString(),
    );

    // Antes da hora marcada, nada sai.
    await run(h, fake, new Date(RUN_AT.getTime() + 30_000));
    expect(fake.callsTo('registerStay')).toHaveLength(1);

    await owner.query(
      'update fnrh_submission set attempts = 6, next_attempt_at = $2 where id = $1',
      [row!.id, RUN_AT],
    );
    fake.failNext('UNAVAILABLE');
    expect(await run(h, fake, new Date(RUN_AT.getTime() + 120_000))).toEqual({
      sent: 0,
      failed: 1,
      blocked: 0,
    });
    expect((await submissions(r.reservationId))[0]).toMatchObject({
      status: 'FAILED',
      attempts: 7,
      last_error: 'FNRH_503',
    });
    expect((await audits(h.tenantId, 'fnrh.failed')).map((a) => a.metadata)).toEqual([
      { submissionId: row!.id, operation: 'REGISTER', code: 'FNRH_503' },
    ]);
  });

  it('dado recusado (400): FAILED na hora com o código do campo', async () => {
    const h = await hotel('recusa');
    const r = await checkedIn(h);
    const fake = new FakeFnrh();
    fake.failNext('BAD_REQUEST', 'FNRH_400_numero_documento');
    await run(h, fake);
    const [row] = await submissions(r.reservationId);
    expect(row).toMatchObject({
      status: 'FAILED',
      attempts: 1,
      last_error: 'FNRH_400_numero_documento',
    });
    const failed = await audits(h.tenantId, 'fnrh.failed');
    expect(failed).toEqual([
      {
        actor_user_id: null,
        metadata: {
          submissionId: row!.id,
          operation: 'REGISTER',
          code: 'FNRH_400_numero_documento',
        },
      },
    ]);
    expect(JSON.stringify(failed)).not.toContain('52998224725');
  });

  it('chave recusada (401): um alerta, conexão a reconectar, a fila para; reconectar volta', async () => {
    const h = await hotel('recusada');
    const a = await checkedIn(h);
    const b = await checkedIn(h);
    const fake = new FakeFnrh();
    fake.failNext('UNAUTHORIZED');
    await run(h, fake);

    expect(fake.callsTo('registerStay')).toHaveLength(1);
    expect(captureException).toHaveBeenCalledTimes(1);
    const [error, hint] = captureException.mock.calls[0]!;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('FNRH_UNAUTHORIZED');
    expect(hint).toEqual({
      extra: { event: 'fnrh.submit', tenantId: h.tenantId, code: 'FNRH_UNAUTHORIZED' },
    });
    const conn = await owner.query<{ status: string }>(
      'select status::text from fnrh_connection where tenant_id = $1',
      [h.tenantId],
    );
    expect(conn.rows[0]!.status).toBe('NEEDS_RECONNECT');
    for (const r of [a, b]) {
      expect(await submissions(r.reservationId)).toMatchObject([
        { status: 'BLOCKED', last_error: 'CONEXAO_RECUSADA', attempts: 0 },
      ]);
    }

    // Sem acesso, a passada seguinte não chama o governo nem alerta de novo.
    await run(h, fake, new Date(RUN_AT.getTime() + 60_000));
    expect(fake.callsTo('registerStay')).toHaveLength(1);
    expect(captureException).toHaveBeenCalledTimes(1);

    await connectFnrh(h.headers, h.slug, CREDENTIAL, { client: new FakeFnrh() });
    for (const r of [a, b]) {
      expect(await submissions(r.reservationId)).toMatchObject([
        { status: 'PENDING', last_error: null },
      ]);
    }
    await run(h, fake, new Date(RUN_AT.getTime() + 120_000));
    for (const r of [a, b]) {
      expect(await submissions(r.reservationId)).toMatchObject([{ status: 'SENT' }]);
    }
  });

  it('hotel suspenso ainda envia (a ficha é obrigação legal)', async () => {
    const h = await hotel('suspenso');
    const r = await checkedIn(h);
    await owner.query(`update tenant set status = 'SUSPENDED' where id = $1`, [h.tenantId]);
    await run(h, new FakeFnrh());
    expect(await submissions(r.reservationId)).toMatchObject([{ status: 'SENT' }]);
  });

  it('hóspede com dados sensíveis: vão no corpo e o audit marca hasSensitive', async () => {
    const h = await hotel('sensivel');
    const r = await reservation(h);
    await saveFicha(h.desk, h.slug, {
      reservationId: r.reservationId,
      guestId: r.primaryId,
      data: full,
    });
    await saveSensitive(h.headers, h.slug, {
      reservationId: r.reservationId,
      guestId: r.primaryId,
      guestAsked: true,
      data: { race: 'PARDA', disability: 'SIM', disabilityType: 'FISICA' },
    });
    await checkIn(h.desk, h.slug, { reservationId: r.reservationId }, { now: () => CHECK_IN_AT });
    const fake = new FakeFnrh();
    await run(h, fake);

    expect(registerBody(fake).dados_hospede[0]!.dados_pessoais).toMatchObject({
      raca_id: 'PARDA',
      deficiencia_id: 'SIM',
      tipo_deficiencia_id: 'FISICA',
    });
    expect((await audits(h.tenantId, 'fnrh.submitted')).map((a) => a.metadata)).toEqual([
      expect.objectContaining({ operation: 'REGISTER', hasSensitive: true }),
    ]);
  });
});
