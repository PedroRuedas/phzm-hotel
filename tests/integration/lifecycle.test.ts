import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createRoomType } from '@/modules/inventory/inventory';
import { cancelReservation } from '@/modules/reservations/change';
import { reservationBalance } from '@/modules/reservations/balance';
import { createDeskReservation } from '@/modules/reservations/desk';
import { searchReservations } from '@/modules/reservations/folio';
import { checkIn, checkOut, markNoShow } from '@/modules/reservations/lifecycle';
import { recordDeskPayment } from '@/modules/reservations/payments';
import { InvalidTransitionError } from '@/modules/reservations/shared';
import { updateTenantSettings } from '@/modules/settings/settings';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { ForbiddenError, NotFoundError } from '@/server/auth/errors';
import { db } from '@/server/db/client';
import { withTenant } from '@/server/db/tenant';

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
  manager: Headers;
  managerId: string;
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
    acceptTerms: true,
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
  const manager = await member(reg.tenantId, `${suffix}-gerente`, 'manager');
  return {
    tenantId: reg.tenantId,
    slug,
    headers,
    desk: desk.headers,
    deskId: desk.userId,
    manager: manager.headers,
    managerId: manager.userId,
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

/** Saldo pela regra única (total + consumos − pago). */
async function balanceOf(h: Hotel, reservationId: string): Promise<number> {
  return (await withTenant(h.tenantId, (tx) => reservationBalance(tx, h.tenantId, reservationId)))
    .balance;
}

/** Paga em dinheiro `amount` centavos (padrão: o saldo inteiro). */
async function pay(h: Hotel, reservationId: string, amount?: number) {
  return recordDeskPayment(h.desk, h.slug, {
    reservationId,
    method: 'CASH',
    kind: 'BALANCE',
    amount: amount ?? (await balanceOf(h, reservationId)),
  });
}

async function state(reservationId: string) {
  const r = await owner.query<{
    status: string;
    total: number;
    pending_balance: number | null;
    pending_reason: string | null;
  }>(
    `select status::text as status, total, pending_balance, pending_reason
       from reservation where id = $1`,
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
    pendingBalance: r.rows[0]!.pending_balance,
    pendingReason: r.rows[0]!.pending_reason,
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
    await pay(h, reservationId);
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
    await pay(h, reservationId);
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
    await pay(h, reservationId);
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
    await pay(h, reservationId);
    await expect(checkOut(h.desk, h.slug, { reservationId }, { now })).resolves.toEqual({
      early: true,
      pending: null,
      removedAmount: 0,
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
    await pay(h, reservationId);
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

/** Quarto (governança) e os eventos de governança dele. */
async function housekeeping(roomId: string) {
  const room = await owner.query<{ status: string }>(
    'select housekeeping_status::text as status from room where id = $1',
    [roomId],
  );
  const events = await owner.query<{
    from: string;
    to: string;
    source: string;
    actor_user_id: string | null;
  }>(
    `select "from"::text as "from", "to"::text as "to", source::text as source, actor_user_id
       from housekeeping_event where room_id = $1 order by created_at`,
    [roomId],
  );
  return { status: room.rows[0]!.status, events: events.rows };
}

describe('check-out e o saldo', () => {
  it('com saldo a receber a Recepção é recusada; pendência só pelo gerente, e o pagamento a limpa', async () => {
    const h = await hotel('out-bal');
    const { reservationId } = await booked(h, FEB);
    await checkIn(h.desk, h.slug, { reservationId }, { now: sp('2034-02-10', '14:00') });
    const now = sp('2034-02-12', '11:00');
    const owed = await balanceOf(h, reservationId);
    expect(owed).toBeGreaterThan(0);

    const refused = checkOut(h.desk, h.slug, { reservationId }, { now });
    await expect(refused).rejects.toBeInstanceOf(InvalidTransitionError);
    await expect(refused).rejects.toThrow(/^Falta receber R\$\s[\d.]+,\d\d\. Registre o pagamento/);

    await expect(
      checkOut(h.desk, h.slug, { reservationId, pendingReason: 'Empresa paga na sexta' }, { now }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect((await state(reservationId)).status).toBe('CHECKED_IN');

    await expect(
      checkOut(
        h.manager,
        h.slug,
        { reservationId, pendingReason: 'Empresa paga na sexta' },
        { now },
      ),
    ).resolves.toEqual({ early: false, pending: owed, removedAmount: 0 });
    let after = await state(reservationId);
    expect(after).toMatchObject({
      status: 'CHECKED_OUT',
      pendingBalance: owed,
      pendingReason: 'Empresa paga na sexta',
    });
    const [audit] = await audits(h.tenantId, 'reservation.checked_out');
    expect(audit).toMatchObject({ actor_user_id: h.managerId });
    expect(audit!.metadata).toMatchObject({ pending: owed });

    // A lista filtra "Com pendência".
    const pendingList = await searchReservations(h.desk, h.slug, { pending: true });
    expect(pendingList.items.map((i) => i.code)).toEqual([audit!.metadata.code]);

    // Pagamento parcial não limpa: a pendência passa a ser o que falta (o motivo fica). O que
    // zera o saldo limpa, na mesma transação.
    await pay(h, reservationId, 1000);
    expect(await state(reservationId)).toMatchObject({
      pendingBalance: owed - 1000,
      pendingReason: 'Empresa paga na sexta',
    });
    await pay(h, reservationId);
    after = await state(reservationId);
    expect(after.pendingBalance).toBeNull();
    expect((await searchReservations(h.desk, h.slug, { pending: true })).items).toEqual([]);
  });

  it('o check-out suja todos os quartos da última noite, com evento de origem CHECKOUT', async () => {
    const h = await hotel('out-dirty');
    const { reservationId, rooms } = await booked(h, [
      { checkIn: '2034-02-10', checkOut: '2034-02-12' },
      { checkIn: '2034-02-10', checkOut: '2034-02-12' },
      { checkIn: '2034-02-08', checkOut: '2034-02-10' },
    ]);
    await checkIn(h.desk, h.slug, { reservationId }, { now: sp('2034-02-08', '14:00') });
    await pay(h, reservationId);
    await checkOut(h.desk, h.slug, { reservationId }, { now: sp('2034-02-12', '11:00') });

    for (const roomId of [rooms[0]!, rooms[1]!]) {
      expect(await housekeeping(roomId)).toEqual({
        status: 'DIRTY',
        events: [{ from: 'CLEAN', to: 'DIRTY', source: 'CHECKOUT', actor_user_id: h.deskId }],
      });
    }
    // O quarto das duas primeiras noites não é da última noite: fica como estava.
    expect(await housekeeping(rooms[2]!)).toEqual({ status: 'CLEAN', events: [] });
  });

  it('antecipado: suja o quarto da noite anterior a hoje', async () => {
    const h = await hotel('out-dirty-early');
    const { reservationId, rooms } = await booked(h, [
      { checkIn: '2034-02-10', checkOut: '2034-02-14' },
    ]);
    await checkIn(h.desk, h.slug, { reservationId }, { now: sp('2034-02-10', '14:00') });
    await pay(h, reservationId);
    await checkOut(h.desk, h.slug, { reservationId }, { now: sp('2034-02-12', '09:00') });
    expect((await housekeeping(rooms[0]!)).status).toBe('DIRTY');
  });
});

describe('saída antecipada: cobrar as noites não usadas?', () => {
  /** Reserva de 4 noites (10 a 14/02) com o snapshot curto antigo `{date, price}`. */
  async function legacy(tag: string) {
    const h = await hotel(tag);
    const { reservationId } = await booked(
      h,
      [{ checkIn: '2034-02-10', checkOut: '2034-02-14' }],
      0,
    );
    const breakdown = [
      { date: '2034-02-10', price: 20000 },
      { date: '2034-02-11', price: 21000 },
      { date: '2034-02-12', price: 22000 },
      { date: '2034-02-13', price: 23000 },
    ];
    await owner.query(
      'update stay set price_breakdown = $2, total = 86000 where reservation_id = $1',
      [reservationId, JSON.stringify(breakdown)],
    );
    await owner.query('update reservation set total = 86000 where id = $1', [reservationId]);
    await checkIn(h.desk, h.slug, { reservationId }, { now: sp('2034-02-10', '14:00') });
    return { h, reservationId, breakdown };
  }

  it('"não cobrar" no 3º dia tira exatamente as noites 3 e 4 do snapshot e do total', async () => {
    const { h, reservationId, breakdown } = await legacy('early-free');
    await pay(h, reservationId, 41000);
    const result = await checkOut(
      h.desk,
      h.slug,
      { reservationId, chargeUnusedNights: false },
      { now: sp('2034-02-12', '09:00') },
    );
    expect(result).toEqual({ early: true, pending: null, removedAmount: 45000 });
    const after = await state(reservationId);
    expect(after.total).toBe(41000);
    expect(after.stays).toMatchObject([{ check_out: '2034-02-12', total: 41000 }]);
    const { rows } = await owner.query<{ price_breakdown: unknown }>(
      'select price_breakdown from stay where reservation_id = $1',
      [reservationId],
    );
    expect(rows[0]!.price_breakdown).toEqual(breakdown.slice(0, 2));
    const [audit] = await audits(h.tenantId, 'reservation.checked_out');
    expect(audit!.metadata).toMatchObject({ early: true, removedAmount: 45000 });
    expect(await balanceOf(h, reservationId)).toBe(0);
  });

  it('por padrão cobra: o total não muda e o saldo conta as noites não usadas', async () => {
    const { h, reservationId } = await legacy('early-charge');
    await pay(h, reservationId, 41000);
    const now = sp('2034-02-12', '09:00');
    await expect(checkOut(h.desk, h.slug, { reservationId }, { now })).rejects.toThrow(
      /^Falta receber R\$\s450,00\./,
    );
    await pay(h, reservationId);
    await expect(checkOut(h.desk, h.slug, { reservationId }, { now })).resolves.toEqual({
      early: true,
      pending: null,
      removedAmount: 0,
    });
    expect((await state(reservationId)).total).toBe(86000);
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
