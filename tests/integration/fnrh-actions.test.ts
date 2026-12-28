import { randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ZodError } from 'zod';

import { FakeFnrh } from '@/modules/fnrh/api/fake-client';
import { connectFnrh } from '@/modules/fnrh/connection';
import {
  cancelFnrhSubmission,
  excludeFnrhGuest,
  resubmitFnrh,
  submitFnrh,
} from '@/modules/fnrh/desk';
import { fnrhAlerts, fnrhErrorText, reservationFnrh } from '@/modules/fnrh/view';
import { addCompanion } from '@/modules/guests/companions';
import { getFicha, saveFicha } from '@/modules/guests/ficha';
import { issuePrecheckinLink, submitPrecheckin } from '@/modules/guests/precheckin';
import { createRoomType } from '@/modules/inventory/inventory';
import { createDeskReservation } from '@/modules/reservations/desk';
import { checkIn } from '@/modules/reservations/lifecycle';
import { InvalidTransitionError } from '@/modules/reservations/shared';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { db } from '@/server/db/client';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner, deleteTenantAsOwner } from '../setup/factories';

process.env.PAYMENTS_ENCRYPTION_KEY = randomBytes(32).toString('base64');

const PASSWORD = 'senha-super-segura';
const CHECK_IN_AT = new Date('2034-03-10T18:00:00.000Z');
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

// Slugs `hotel-fac-*` com sufixo aleatório: o banco de teste é compartilhado.
async function hotel(tag: string): Promise<Hotel> {
  const suffix = `fac-${tag}-${randomUUID().slice(0, 6)}`;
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

const CPF_ANA = '111.444.777-35';

/** Ficha completa da acompanhante (contato e dados da reserva vêm do principal). */
const ana = {
  ...full,
  name: 'Ana Pereira',
  email: 'ana.pereira@example.com',
  phone: '',
  gender: 'MULHER',
  birthDate: '1987-07-02',
  cpf: CPF_ANA,
};

const tokenOf = (url: string) => /\/pre-checkin\/([^/?#]+)$/.exec(url)![1]!;
const ip = () => `10.79.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;

/** Reserva para 2 adultos com a ficha do principal completa e o check-in feito. */
async function checkedIn(h: Hotel, { ficha = true } = {}) {
  const roomId = (await createRoomAsOwner(owner, h.tenantId, h.roomTypeId)).id;
  const created = await createDeskReservation(h.headers, h.slug, {
    guest: { name: 'Carlos Pereira' },
    stays: [
      {
        roomId,
        ratePlanId: h.ratePlanId,
        checkIn: '2034-03-10',
        checkOut: '2034-03-12',
        adults: 2,
      },
    ],
  });
  const view = await getFicha(h.desk, h.slug, created.code);
  const primaryId = view.guests[0]!.guestId;
  if (ficha) {
    await saveFicha(h.desk, h.slug, {
      reservationId: created.reservationId,
      guestId: primaryId,
      data: full,
    });
  }
  await checkIn(
    h.desk,
    h.slug,
    { reservationId: created.reservationId },
    { now: () => CHECK_IN_AT },
  );
  return { ...created, primaryId };
}

interface SubmissionRow {
  id: string;
  operation: string;
  guest_id: string | null;
  status: string;
  last_error: string | null;
  attempts: number;
}

async function submissions(reservationId: string): Promise<SubmissionRow[]> {
  const { rows } = await owner.query<SubmissionRow>(
    `select id, operation::text, guest_id, status::text, last_error, attempts
       from fnrh_submission where reservation_id = $1 order by created_at, operation`,
    [reservationId],
  );
  return rows;
}

async function registerOf(reservationId: string): Promise<SubmissionRow> {
  const row = (await submissions(reservationId)).find((s) => s.operation === 'REGISTER');
  if (!row) throw new Error('sem REGISTER');
  return row;
}

async function audits(tenantId: string, action: string) {
  const { rows } = await owner.query<{ metadata: Record<string, unknown> }>(
    'select metadata from audit_log where tenant_id = $1 and action = $2 order by created_at',
    [tenantId, action],
  );
  return rows.map((r) => r.metadata);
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

describe('ações do cartão FNRH', () => {
  it('"Enviar ao governo" reativa um REGISTER cancelado, com tentativas zeradas', async () => {
    const h = await hotel('enviar');
    const r = await checkedIn(h);
    const reg = await registerOf(r.reservationId);
    await owner.query(
      `update fnrh_submission set status = 'CANCELLED', attempts = 3 where id = $1`,
      [reg.id],
    );

    await submitFnrh(h.desk, h.slug, { reservationId: r.reservationId });

    expect(await registerOf(r.reservationId)).toMatchObject({
      status: 'PENDING',
      attempts: 0,
      last_error: null,
    });
    expect(await audits(h.tenantId, 'fnrh.resubmitted')).toEqual([
      { reservationId: r.reservationId },
    ]);
  });

  it('"Reenviar" só vale para envio com erro: SENT recusa, FAILED volta à fila', async () => {
    const h = await hotel('reenviar');
    const r = await checkedIn(h);
    const reg = await registerOf(r.reservationId);
    await owner.query(`update fnrh_submission set status = 'SENT', sent_at = now() where id = $1`, [
      reg.id,
    ]);
    await expect(resubmitFnrh(h.desk, h.slug, { submissionId: reg.id })).rejects.toBeInstanceOf(
      InvalidTransitionError,
    );
    expect(await registerOf(r.reservationId)).toMatchObject({ status: 'SENT' });

    await owner.query(
      `update fnrh_submission set status = 'FAILED', sent_at = null, attempts = 7,
              last_error = 'FNRH_400_cpf' where id = $1`,
      [reg.id],
    );
    await resubmitFnrh(h.desk, h.slug, { submissionId: reg.id });
    expect(await registerOf(r.reservationId)).toMatchObject({
      status: 'PENDING',
      attempts: 0,
      last_error: null,
    });
    expect(await audits(h.tenantId, 'fnrh.resubmitted')).toEqual([{ submissionId: reg.id }]);
  });

  it('"Não enviar" no REGISTER com erro cancela o ADD_GUEST pendente da reserva', async () => {
    const h = await hotel('cancelar');
    const r = await checkedIn(h);
    const { guestId } = await addCompanion(h.desk, h.slug, {
      reservationId: r.reservationId,
      data: { name: 'Ana Pereira' },
    });
    const reg = await registerOf(r.reservationId);
    await owner.query(
      `update fnrh_submission set status = 'FAILED', last_error = 'FNRH_400' where id = $1`,
      [reg.id],
    );
    await owner.query(
      `insert into fnrh_submission
         (id, tenant_id, reservation_id, guest_id, operation, status, idempotency_key, updated_at)
       values (gen_random_uuid(), $1, $2, $3, 'ADD_GUEST', 'PENDING', $4, now())`,
      [h.tenantId, r.reservationId, guestId, `${r.reservationId}:ADD_GUEST:${guestId}`],
    );

    await expect(
      cancelFnrhSubmission(h.desk, h.slug, { submissionId: reg.id, reason: 'ok' }),
    ).rejects.toBeInstanceOf(ZodError);

    await cancelFnrhSubmission(h.desk, h.slug, {
      submissionId: reg.id,
      reason: 'Hóspede estrangeiro, documento será enviado em papel',
    });
    expect((await submissions(r.reservationId)).map((s) => [s.operation, s.status])).toEqual([
      ['REGISTER', 'CANCELLED'],
      ['ADD_GUEST', 'CANCELLED'],
    ]);
    // O motivo é texto livre: não vai para o audit.
    expect(await audits(h.tenantId, 'fnrh.cancelled')).toEqual([
      { submissionId: reg.id, operation: 'REGISTER' },
    ]);

    // Já cancelado: não dá para cancelar de novo.
    await expect(
      cancelFnrhSubmission(h.desk, h.slug, { submissionId: reg.id, reason: 'De novo, por favor' }),
    ).rejects.toBeInstanceOf(InvalidTransitionError);
  });

  it('o principal não pode ser excluído do envio', async () => {
    const h = await hotel('principal');
    const r = await checkedIn(h);
    await expect(
      excludeFnrhGuest(h.desk, h.slug, {
        reservationId: r.reservationId,
        guestId: r.primaryId,
        reason: 'Não quer ir ao governo',
      }),
    ).rejects.toBeInstanceOf(InvalidTransitionError);
    expect(await audits(h.tenantId, 'fnrh.guest_excluded')).toEqual([]);
  });

  it('excluir um acompanhante sem ficha destrava o REGISTER (BLOCKED → PENDING)', async () => {
    const h = await hotel('excluir');
    const r = await checkedIn(h);
    const { guestId } = await addCompanion(h.desk, h.slug, {
      reservationId: r.reservationId,
      data: { name: 'Ana Pereira' },
    });
    expect(await registerOf(r.reservationId)).toMatchObject({
      status: 'BLOCKED',
      last_error: 'FICHA_INCOMPLETA',
    });
    const before = await reservationFnrh(h.desk, h.slug, r.reservationId);
    expect(before.guests.map((g) => g.statusText)).toEqual([
      'Parada: falta a ficha de Ana',
      'Parada: ficha incompleta',
    ]);

    await excludeFnrhGuest(h.desk, h.slug, {
      reservationId: r.reservationId,
      guestId,
      reason: 'Criança de colo sem documento',
    });

    expect(await registerOf(r.reservationId)).toMatchObject({
      status: 'PENDING',
      last_error: null,
    });
    const { rows } = await owner.query<{ fnrh_excluded_reason: string | null }>(
      'select fnrh_excluded_reason from reservation_guest where reservation_id = $1 and guest_id = $2',
      [r.reservationId, guestId],
    );
    expect(rows[0]!.fnrh_excluded_reason).toBe('Criança de colo sem documento');
    expect(await audits(h.tenantId, 'fnrh.guest_excluded')).toEqual([{ guestId }]);
    const after = await reservationFnrh(h.desk, h.slug, r.reservationId);
    expect(after.guests.map((g) => [g.firstName, g.excluded, g.statusText])).toEqual([
      ['Carlos', false, 'Na fila'],
      ['Ana', true, 'Não vai ao governo'],
    ]);
  });

  it('com o REGISTER em voo (PROCESSING), o acompanhante não pode ser excluído', async () => {
    const h = await hotel('emvoo');
    const r = await checkedIn(h);
    const { guestId } = await addCompanion(h.desk, h.slug, {
      reservationId: r.reservationId,
      data: { name: 'Ana Pereira' },
    });
    const reg = await registerOf(r.reservationId);
    // O job já montou o corpo com a Ana e está chamando o governo.
    await owner.query(`update fnrh_submission set status = 'PROCESSING' where id = $1`, [reg.id]);

    const view = await reservationFnrh(h.desk, h.slug, r.reservationId);
    expect(view.guests.map((g) => [g.firstName, g.canExclude])).toEqual([
      ['Carlos', false],
      ['Ana', false],
    ]);
    await expect(
      excludeFnrhGuest(h.desk, h.slug, {
        reservationId: r.reservationId,
        guestId,
        reason: 'Criança de colo sem documento',
      }),
    ).rejects.toThrow('Este hóspede já foi enviado ao governo.');
    const { rows } = await owner.query<{ fnrh_excluded_at: Date | null }>(
      'select fnrh_excluded_at from reservation_guest where reservation_id = $1 and guest_id = $2',
      [r.reservationId, guestId],
    );
    expect(rows[0]!.fnrh_excluded_at).toBeNull();
    expect(await audits(h.tenantId, 'fnrh.guest_excluded')).toEqual([]);
  });
});

describe('telas FNRH', () => {
  it('Hoje conta um BLOCKED e um FAILED e lista as reservas', async () => {
    const h = await hotel('hoje');
    const blocked = await checkedIn(h, { ficha: false });
    const failed = await checkedIn(h);
    await owner.query(
      `update fnrh_submission set status = 'FAILED', last_error = 'FNRH_400' where reservation_id = $1`,
      [failed.reservationId],
    );

    const alerts = await fnrhAlerts(h.desk, h.slug);
    expect(alerts.blocked).toBe(1);
    expect(alerts.failed).toBe(1);
    expect(alerts.needsReconnect).toBe(false);
    expect(alerts.reservations.map((x) => x.code).sort()).toEqual(
      [blocked.code, failed.code].sort(),
    );
    expect(alerts.reservations.map((x) => x.guestName)).toEqual(
      expect.arrayContaining(['Carlos Pereira', 'Carlos Pereira da Silva']),
    );
  });

  it('erro do governo em palavras', async () => {
    expect(fnrhErrorText('FNRH_400_numero_documento')).toBe(
      'Erro: o governo recusou o número do documento',
    );
    expect(fnrhErrorText('FNRH_400_data_nascimento')).toBe(
      'Erro: o governo recusou a data de nascimento',
    );
    expect(fnrhErrorText('FNRH_400')).toBe('Erro: o governo recusou a ficha');

    const h = await hotel('erro');
    const r = await checkedIn(h);
    await owner.query(
      `update fnrh_submission set status = 'FAILED', last_error = 'FNRH_400_numero_documento'
        where reservation_id = $1`,
      [r.reservationId],
    );
    const view = await reservationFnrh(h.desk, h.slug, r.reservationId);
    expect(view.guests[0]!.statusText).toBe('Erro: o governo recusou o número do documento');
    expect(view.register).toMatchObject({ status: 'FAILED' });
  });

  it('ficha mudada depois do REGISTER enviado: "Enviada. Mudanças depois do envio não vão ao governo."', async () => {
    const h = await hotel('mudou');
    const r = await checkedIn(h);
    await owner.query(
      // Enviada depois da ficha gravada no `checkedIn` (o audit dela fica antes do envio).
      `update fnrh_submission set status = 'SENT', sent_at = clock_timestamp()
        where reservation_id = $1`,
      [r.reservationId],
    );
    await owner.query(
      `update reservation_guest set fnrh_hospede_id = 'h-1'
        where reservation_id = $1 and guest_id = $2`,
      [r.reservationId, r.primaryId],
    );
    const sent = await reservationFnrh(h.desk, h.slug, r.reservationId);
    expect(sent.connected).toBe(true);
    expect(sent.guests[0]!.statusText).toBe('Enviada');
    expect(sent.guests[0]!.lastSentAt).toBeInstanceOf(Date);
    expect(sent.missingCompanions).toBe(1);

    await saveFicha(h.desk, h.slug, {
      reservationId: r.reservationId,
      guestId: r.primaryId,
      data: { ...full, street: 'Rua Augusta' },
    });
    const changed = await reservationFnrh(h.desk, h.slug, r.reservationId);
    expect(changed.guests[0]!.statusText).toBe(
      'Enviada. Mudanças depois do envio não vão ao governo.',
    );
  });

  it('pré-check-in depois do REGISTER enviado que muda só a acompanhante: só ela tem o aviso', async () => {
    const h = await hotel('mudoupre');
    const r = await checkedIn(h);
    const { guestId: anaId } = await addCompanion(h.desk, h.slug, {
      reservationId: r.reservationId,
      data: { name: ana.name, cpf: CPF_ANA },
    });
    await owner.query(
      `update fnrh_submission set status = 'SENT', sent_at = clock_timestamp()
        where reservation_id = $1`,
      [r.reservationId],
    );
    await owner.query(
      `update reservation_guest set fnrh_hospede_id = 'h-' || position
        where reservation_id = $1`,
      [r.reservationId],
    );
    const sent = await reservationFnrh(h.desk, h.slug, r.reservationId);
    expect(sent.guests.map((g) => g.statusText)).toEqual(['Enviada', 'Enviada']);

    // O pré-check-in continua aberto com a reserva hospedada: a Ana completa a ficha dela e o
    // principal manda a mesma que já estava gravada.
    const link = await issuePrecheckinLink(
      h.desk,
      h.slug,
      { reservationId: r.reservationId },
      CHECK_IN_AT,
    );
    const result = await submitPrecheckin(
      tokenOf(link.url),
      {
        consent: true,
        guests: [
          { slot: 0, data: full },
          { slot: 1, data: ana },
        ],
      },
      ip(),
      CHECK_IN_AT,
    );
    expect(result.fields).toEqual([]);
    expect(result.guests[1]).toMatchObject({ guestId: anaId, created: false });

    const changed = await reservationFnrh(h.desk, h.slug, r.reservationId);
    expect(changed.guests.map((g) => [g.firstName, g.statusText])).toEqual([
      ['Carlos', 'Enviada'],
      ['Ana', 'Enviada. Mudanças depois do envio não vão ao governo.'],
    ]);
  });
});
