import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createRoomType } from '@/modules/inventory/inventory';
import { cancelReservation } from '@/modules/reservations/change';
import { createDeskReservation } from '@/modules/reservations/desk';
import { checkIn, checkOut, markNoShow } from '@/modules/reservations/lifecycle';
import { recordDeskPayment } from '@/modules/reservations/payments';
import { InvalidTransitionError } from '@/modules/reservations/shared';
import { updateTenantSettings } from '@/modules/settings/settings';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { ForbiddenError, NotFoundError } from '@/server/auth/errors';
import { db } from '@/server/db/client';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner } from '../setup/factories';

const PASSWORD = 'senha-super-segura';
let owner: pg.Client;

interface Hotel {
  tenantId: string;
  slug: string;
  /** Dono (quem registrou o hotel). */
  headers: Headers;
  desk: Headers;
  deskId: string;
  cleaning: Headers;
  roomTypeId: string;
  ratePlanId: string;
}

async function member(tenantId: string, tag: string, role: string) {
  const email = `${tag}@example.com`;
  const res = await getAuth().api.signUpEmail({ body: { name: tag, email, password: PASSWORD } });
  await owner.query(
    `insert into member (id, organization_id, user_id, role, created_at)
     values (gen_random_uuid(), $1, $2, $3, now())`,
    [tenantId, res.user.id, role],
  );
  return { headers: await signInHeaders(email, PASSWORD), userId: res.user.id };
}

// Slugs `hotel-cic-*` com sufixo aleatório: o banco de teste é compartilhado.
async function hotel(tag: string): Promise<Hotel> {
  const suffix = `cic-${tag}-${randomUUID().slice(0, 6)}`;
  const email = `${suffix}@example.com`;
  const slug = `hotel-${suffix}`;
  const reg = await registerHotel({
    ownerName: 'Maria Souza',
    email,
    password: PASSWORD,
    hotelName: `Hotel ${suffix}`,
    slug,
  });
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
  const desk = await member(reg.tenantId, `${suffix}-recepcao`, 'front_desk');
  const cleaning = await member(reg.tenantId, `${suffix}-limpeza`, 'housekeeping');
  return {
    tenantId: reg.tenantId,
    slug,
    headers,
    desk: desk.headers,
    deskId: desk.userId,
    cleaning: cleaning.headers,
    roomTypeId: type.id,
    ratePlanId: rows[0]!.id,
  };
}

const CREATED = () => new Date('2034-01-01T12:00:00Z');

/** Instante UTC de um horário de São Paulo (UTC-3, sem horário de verão em 2034). */
function sp(date: string, time: string): () => Date {
  const at = new Date(`${date}T${time}:00-03:00`);
  return () => at;
}

interface StaySpec {
  roomId?: string;
  checkIn: string;
  checkOut: string;
}

/** Reserva CONFIRMED (balcão) com as estadias dadas e `paid` centavos de sinal em Pix. */
async function booked(h: Hotel, stays: StaySpec[], paid = 3000) {
  const rooms: string[] = [];
  for (const s of stays) {
    rooms.push(s.roomId ?? (await createRoomAsOwner(owner, h.tenantId, h.roomTypeId)).id);
  }
  const { reservationId } = await createDeskReservation(
    h.headers,
    h.slug,
    {
      guest: { name: 'João da Silva' },
      stays: stays.map((s, i) => ({
        roomId: rooms[i]!,
        ratePlanId: h.ratePlanId,
        checkIn: s.checkIn,
        checkOut: s.checkOut,
        adults: 2,
      })),
    },
    { now: CREATED },
  );
  if (paid > 0) {
    await recordDeskPayment(h.headers, h.slug, {
      reservationId,
      method: 'PIX_MANUAL',
      kind: 'DEPOSIT',
      amount: paid,
    });
  }
  return { reservationId, rooms };
}

/** Uma reserva nova no mesmo quarto, nas noites dadas: prova que estão livres. */
async function bookAgain(h: Hotel, roomId: string, from: string, to: string) {
  return createDeskReservation(
    h.headers,
    h.slug,
    {
      guest: { name: 'Ana Lima' },
      stays: [{ roomId, ratePlanId: h.ratePlanId, checkIn: from, checkOut: to, adults: 2 }],
    },
    { now: CREATED },
  );
}

async function state(reservationId: string) {
  const r = await owner.query<{ status: string; total: number }>(
    'select status::text as status, total from reservation where id = $1',
    [reservationId],
  );
  const stays = await owner.query<{
    id: string;
    check_in: string;
    check_out: string;
    total: number;
    active: boolean | null;
    start_date: string | null;
    end_date: string | null;
  }>(
    `select s.id, s.check_in::text as check_in, s.check_out::text as check_out, s.total,
            o.active, o.start_date::text as start_date, o.end_date::text as end_date
       from stay s left join room_occupancy o on o.stay_id = s.id
      where s.reservation_id = $1
      order by s.check_in, s.id`,
    [reservationId],
  );
  const payments = await owner.query<{ kind: string; amount: number; status: string }>(
    `select kind::text as kind, amount, status::text as status
       from payment where reservation_id = $1 order by created_at`,
    [reservationId],
  );
  return {
    status: r.rows[0]!.status,
    total: r.rows[0]!.total,
    stays: stays.rows,
    payments: payments.rows,
  };
}

async function audits(tenantId: string, action: string) {
  const { rows } = await owner.query<{ actor_user_id: string; metadata: Record<string, unknown> }>(
    'select actor_user_id, metadata from audit_log where tenant_id = $1 and action = $2 order by created_at',
    [tenantId, action],
  );
  return rows;
}

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  await owner.end();
  await db.$disconnect();
});

const FEB = [{ checkIn: '2034-02-10', checkOut: '2034-02-12' }];

describe('checkIn', () => {
  it('antes do dia da chegada é recusado; no dia, a reserva fica hospedada', async () => {
    const h = await hotel('in');
    const { reservationId } = await booked(h, FEB);

    // 23:30 de 09/02 em São Paulo (02:30Z de 10/02): ainda é véspera no fuso do hotel.
    const eve = checkIn(h.desk, h.slug, { reservationId }, { now: sp('2034-02-09', '23:30') });
    await expect(eve).rejects.toBeInstanceOf(InvalidTransitionError);
    await expect(eve).rejects.toThrow('O check-in só pode ser feito a partir de 10/02.');
    expect((await state(reservationId)).status).toBe('CONFIRMED');

    await checkIn(h.desk, h.slug, { reservationId }, { now: sp('2034-02-10', '00:10') });
    expect((await state(reservationId)).status).toBe('CHECKED_IN');
    const [audit] = await audits(h.tenantId, 'reservation.checked_in');
    expect(audit).toMatchObject({ actor_user_id: h.deskId });
    expect(audit!.metadata).toMatchObject({ from: 'CONFIRMED', on: '2034-02-10' });
  });

  it('só de reserva confirmada: pendente ou já hospedada são recusadas', async () => {
    const h = await hotel('in-st');
    const { reservationId } = await booked(h, FEB);
    const now = sp('2034-02-10', '14:00');
    await checkIn(h.desk, h.slug, { reservationId }, { now });
    await expect(checkIn(h.desk, h.slug, { reservationId }, { now })).rejects.toThrow(
      'Esta reserva já está em hospedagem.',
    );

    const roomId = (await createRoomAsOwner(owner, h.tenantId, h.roomTypeId)).id;
    const pending = await createDeskReservation(
      h.headers,
      h.slug,
      {
        guest: { name: 'Pendente' },
        stays: [
          {
            roomId,
            ratePlanId: h.ratePlanId,
            checkIn: '2034-02-10',
            checkOut: '2034-02-12',
            adults: 2,
          },
        ],
        awaitDeposit: true,
      },
      { now: CREATED },
    );
    const refused = checkIn(h.desk, h.slug, { reservationId: pending.reservationId }, { now });
    await expect(refused).rejects.toBeInstanceOf(InvalidTransitionError);
    await expect(refused).rejects.toThrow('Confirme o sinal antes do check-in.');
  });

  it('depois que o período da reserva terminou é recusado', async () => {
    const h = await hotel('in-late');
    const { reservationId } = await booked(h, FEB);
    await expect(
      checkIn(h.desk, h.slug, { reservationId }, { now: sp('2034-02-12', '10:00') }),
    ).rejects.toThrow(/já terminou/);
    expect((await state(reservationId)).status).toBe('CONFIRMED');
  });
});

describe('checkOut', () => {
  it('no último dia: encerra sem mexer nas datas (early false)', async () => {
    const h = await hotel('out');
    const { reservationId } = await booked(h, FEB);
    await checkIn(h.desk, h.slug, { reservationId }, { now: sp('2034-02-10', '14:00') });
    await checkOut(h.desk, h.slug, { reservationId }, { now: sp('2034-02-12', '11:00') });

    const after = await state(reservationId);
    expect(after.status).toBe('CHECKED_OUT');
    expect(after.stays).toMatchObject([
      { check_in: '2034-02-10', check_out: '2034-02-12', active: true, end_date: '2034-02-12' },
    ]);
    const [audit] = await audits(h.tenantId, 'reservation.checked_out');
    expect(audit!.metadata).toMatchObject({ early: false, on: '2034-02-12' });
  });

  it('depois do último dia (permanência além do previsto): early false e nada é remodelado', async () => {
    const h = await hotel('out-over');
    const { reservationId } = await booked(h, FEB);
    await checkIn(h.desk, h.slug, { reservationId }, { now: sp('2034-02-10', '14:00') });
    await checkOut(h.desk, h.slug, { reservationId }, { now: sp('2034-02-14', '11:00') });

    const after = await state(reservationId);
    expect(after.status).toBe('CHECKED_OUT');
    expect(after.stays).toMatchObject([
      { check_in: '2034-02-10', check_out: '2034-02-12', active: true, end_date: '2034-02-12' },
    ]);
    const [audit] = await audits(h.tenantId, 'reservation.checked_out');
    expect(audit!.metadata).toMatchObject({ early: false, on: '2034-02-14' });
  });

  it('antecipado: a estadia termina hoje, as noites seguintes ficam livres e o total não muda', async () => {
    const h = await hotel('out-early');
    const { reservationId, rooms } = await booked(h, [
      { checkIn: '2034-02-10', checkOut: '2034-02-13' },
    ]);
    const before = await state(reservationId);
    await checkIn(h.desk, h.slug, { reservationId }, { now: sp('2034-02-10', '14:00') });
    await checkOut(h.desk, h.slug, { reservationId }, { now: sp('2034-02-11', '09:00') });

    const after = await state(reservationId);
    expect(after.status).toBe('CHECKED_OUT');
    expect(after.total).toBe(before.total);
    expect(after.stays).toMatchObject([
      {
        check_in: '2034-02-10',
        check_out: '2034-02-11',
        total: before.stays[0]!.total,
        active: true,
        start_date: '2034-02-10',
        end_date: '2034-02-11',
      },
    ]);
    const [audit] = await audits(h.tenantId, 'reservation.checked_out');
    expect(audit!.metadata).toMatchObject({ early: true, on: '2034-02-11' });

    // As noites de 11 e 12 voltaram a ser vendáveis no mesmo quarto.
    await expect(bookAgain(h, rooms[0]!, '2034-02-11', '2034-02-13')).resolves.toBeTruthy();
  });

  it('no próprio dia da chegada: sem noite a manter, a ocupação é liberada e as datas ficam', async () => {
    const h = await hotel('out-same');
    const { reservationId, rooms } = await booked(h, FEB);
    const now = sp('2034-02-10', '14:00');
    await checkIn(h.desk, h.slug, { reservationId }, { now });
    await expect(checkOut(h.desk, h.slug, { reservationId }, { now })).resolves.toEqual({
      early: true,
    });
    const after = await state(reservationId);
    expect(after.status).toBe('CHECKED_OUT');
    expect(after.stays).toMatchObject([
      { check_in: '2034-02-10', check_out: '2034-02-12', active: false },
    ]);
    await expect(bookAgain(h, rooms[0]!, '2034-02-10', '2034-02-12')).resolves.toBeTruthy();
  });

  it('antecipado com duas estadias: a em curso encurta, a que nem começou é liberada', async () => {
    const h = await hotel('out-multi');
    const { reservationId, rooms } = await booked(h, [
      { checkIn: '2034-02-10', checkOut: '2034-02-13' },
      { checkIn: '2034-02-12', checkOut: '2034-02-14' },
    ]);
    await checkIn(h.desk, h.slug, { reservationId }, { now: sp('2034-02-10', '14:00') });
    await checkOut(h.desk, h.slug, { reservationId }, { now: sp('2034-02-11', '09:00') });

    const after = await state(reservationId);
    expect(after.stays).toMatchObject([
      { check_in: '2034-02-10', check_out: '2034-02-11', active: true },
      { check_in: '2034-02-12', check_out: '2034-02-14', active: false },
    ]);
    await expect(bookAgain(h, rooms[0]!, '2034-02-11', '2034-02-13')).resolves.toBeTruthy();
    await expect(bookAgain(h, rooms[1]!, '2034-02-12', '2034-02-14')).resolves.toBeTruthy();
  });

  it('de reserva que não fez check-in é recusado', async () => {
    const h = await hotel('out-st');
    const { reservationId } = await booked(h, FEB);
    const refused = checkOut(h.desk, h.slug, { reservationId }, { now: sp('2034-02-11', '09:00') });
    await expect(refused).rejects.toBeInstanceOf(InvalidTransitionError);
    await expect(refused).rejects.toThrow('Faça o check-in antes do check-out.');
    expect((await state(reservationId)).status).toBe('CONFIRMED');
  });
});

describe('markNoShow', () => {
  it('antes do corte é recusado; depois, libera os quartos e mantém o pagamento', async () => {
    const h = await hotel('ns');
    const { reservationId, rooms } = await booked(h, FEB, 3000);

    const early = markNoShow(h.desk, h.slug, { reservationId }, { now: sp('2034-02-10', '17:59') });
    await expect(early).rejects.toBeInstanceOf(InvalidTransitionError);
    await expect(early).rejects.toThrow(
      'O não comparecimento só pode ser marcado a partir das 18:00 de 10/02.',
    );
    expect((await state(reservationId)).status).toBe('CONFIRMED');

    await markNoShow(h.desk, h.slug, { reservationId }, { now: sp('2034-02-10', '18:00') });
    const after = await state(reservationId);
    expect(after.status).toBe('NO_SHOW');
    expect(after.stays.map((s) => s.active)).toEqual([false]);
    expect(after.payments).toEqual([{ kind: 'DEPOSIT', amount: 3000, status: 'APPROVED' }]);
    const [audit] = await audits(h.tenantId, 'reservation.no_show');
    expect(audit).toMatchObject({ actor_user_id: h.deskId });
    expect(audit!.metadata).toMatchObject({ from: 'CONFIRMED', retained: 3000 });

    await expect(bookAgain(h, rooms[0]!, '2034-02-10', '2034-02-12')).resolves.toBeTruthy();
  });

  it('usa o horário de corte configurado pelo hotel', async () => {
    const h = await hotel('ns-cut');
    await updateTenantSettings(h.headers, h.slug, { noShowCutoffTime: '14:30' });
    const { reservationId } = await booked(h, FEB);
    await expect(
      markNoShow(h.desk, h.slug, { reservationId }, { now: sp('2034-02-10', '14:29') }),
    ).rejects.toThrow('a partir das 14:30 de 10/02');
    await markNoShow(h.desk, h.slug, { reservationId }, { now: sp('2034-02-10', '14:30') });
    expect((await state(reservationId)).status).toBe('NO_SHOW');
  });

  it('de reserva hospedada é recusado', async () => {
    const h = await hotel('ns-in');
    const { reservationId } = await booked(h, FEB);
    await checkIn(h.desk, h.slug, { reservationId }, { now: sp('2034-02-10', '14:00') });
    const refused = markNoShow(
      h.desk,
      h.slug,
      { reservationId },
      { now: sp('2034-02-10', '20:00') },
    );
    await expect(refused).rejects.toBeInstanceOf(InvalidTransitionError);
    await expect(refused).rejects.toThrow('O hóspede já fez check-in.');
    const after = await state(reservationId);
    expect(after.status).toBe('CHECKED_IN');
    expect(after.stays.map((s) => s.active)).toEqual([true]);
  });
});

describe('concorrência', () => {
  it('check-in e no-show ao mesmo tempo: só um vale, e o estado fica consistente', async () => {
    const h = await hotel('race');
    const { reservationId } = await booked(h, FEB);
    const now = sp('2034-02-10', '20:00');
    const results = await Promise.allSettled([
      checkIn(h.desk, h.slug, { reservationId }, { now }),
      markNoShow(h.headers, h.slug, { reservationId }, { now }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(InvalidTransitionError);
    const after = await state(reservationId);
    expect(after.stays.map((s) => s.active)).toEqual([after.status === 'CHECKED_IN']);
  });
});

describe('concorrência check-in x cancelamento', () => {
  it('só um vale e a ocupação fica consistente com o status', async () => {
    const h = await hotel('race-cancel');
    const { reservationId } = await booked(h, FEB, 0);
    const now = sp('2034-02-10', '14:00');
    const results = await Promise.allSettled([
      checkIn(h.desk, h.slug, { reservationId }, { now }),
      cancelReservation(h.headers, h.slug, { reservationId, byHotel: false }, { now }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(InvalidTransitionError);
    const after = await state(reservationId);
    expect(['CHECKED_IN', 'CANCELLED']).toContain(after.status);
    // Quem ganhou decide a ocupação: hospedada mantém o quarto, cancelada o libera.
    expect(after.stays.map((s) => s.active)).toEqual([after.status === 'CHECKED_IN']);
  });
});

describe('permissões', () => {
  it('a Limpeza recebe ForbiddenError em check-in, check-out e no-show', async () => {
    const h = await hotel('403');
    const { reservationId } = await booked(h, FEB);
    const now = sp('2034-02-10', '20:00');
    await expect(checkIn(h.cleaning, h.slug, { reservationId }, { now })).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    await expect(checkOut(h.cleaning, h.slug, { reservationId }, { now })).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    await expect(markNoShow(h.cleaning, h.slug, { reservationId }, { now })).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    expect((await state(reservationId)).status).toBe('CONFIRMED');
  });

  it('reserva de outro hotel não é encontrada', async () => {
    const a = await hotel('iso-a');
    const b = await hotel('iso-b');
    const { reservationId } = await booked(a, FEB);
    await expect(
      checkIn(b.desk, b.slug, { reservationId }, { now: sp('2034-02-10', '14:00') }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect((await state(reservationId)).status).toBe('CONFIRMED');
  });
});
