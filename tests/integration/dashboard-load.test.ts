import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ZodError } from 'zod';

import { GET as exportCsv } from '@/app/(app)/[tenantSlug]/indicadores/exportar/route';
import { eachNight, type LocalDate } from '@/lib/dates';
import { computeKpis } from '@/modules/dashboard/kpis';
import { loadKpiDataset, loadTodayMovements } from '@/modules/dashboard/load';
import { createRoomType } from '@/modules/inventory/inventory';
import { createDeskReservation } from '@/modules/reservations/desk';
import { searchReservations } from '@/modules/reservations/folio';
import { checkIn, checkOut } from '@/modules/reservations/lifecycle';
import { loadToday } from '@/modules/reservations/today';
import { recordDeskPayment } from '@/modules/reservations/payments';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { ForbiddenError } from '@/server/auth/errors';
import { db } from '@/server/db/client';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner, deleteTenantAsOwner } from '../setup/factories';

const PASSWORD = 'senha-super-segura';
const NOW = new Date('2034-05-20T15:00:00Z');
const FROM = '2034-05-01' as LocalDate;
const TO = '2034-05-11' as LocalDate;

let owner: pg.Client;
const tenants: string[] = [];

interface Hotel {
  tenantId: string;
  slug: string;
  headers: Headers;
  desk: Headers;
  cleaning: Headers;
  manager: Headers;
  ratePlanId: string;
  rooms: string[];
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
  const suffix = `kpi-${tag}-${randomUUID().slice(0, 6)}`;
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
  const rooms: string[] = [];
  for (let i = 0; i < 2; i++)
    rooms.push((await createRoomAsOwner(owner, reg.tenantId, type.id)).id);
  // Um quarto inativo não entra nas noites disponíveis.
  const inactive = await createRoomAsOwner(owner, reg.tenantId, type.id);
  await owner.query('update room set active = false where id = $1', [inactive.id]);
  return {
    tenantId: reg.tenantId,
    slug,
    headers,
    desk: await member(reg.tenantId, `${suffix}-recepcao`, 'front_desk'),
    cleaning: await member(reg.tenantId, `${suffix}-limpeza`, 'housekeeping'),
    manager: await member(reg.tenantId, `${suffix}-gerente`, 'manager'),
    ratePlanId: rows[0]!.id,
    rooms,
  };
}

async function book(
  h: Hotel,
  roomId: string,
  checkIn: string,
  checkOut: string,
  status: string,
): Promise<{ reservationId: string; code: string }> {
  const { reservationId } = await createDeskReservation(h.headers, h.slug, {
    guest: { name: 'Joana Lima' },
    stays: [{ roomId, ratePlanId: h.ratePlanId, checkIn, checkOut, adults: 2 }],
  });
  const { rows } = await owner.query<{ code: string }>(
    'update reservation set status = $2 where id = $1 returning code',
    [reservationId, status],
  );
  // Snapshot conhecido (formato atual, `total` por noite): R$ 250,00 por noite.
  const nights = eachNight(checkIn as LocalDate, checkOut as LocalDate).map((date) => ({
    date,
    total: 25000,
  }));
  await owner.query('update stay set price_breakdown = $2 where reservation_id = $1', [
    reservationId,
    JSON.stringify(nights),
  ]);
  return { reservationId, code: rows[0]!.code };
}

async function pay(
  h: Hotel,
  reservationId: string,
  amount: number,
  approvedAt: string,
  kind = 'DEPOSIT',
): Promise<void> {
  await owner.query(
    `insert into payment (id, tenant_id, reservation_id, kind, method, amount, status, approved_at)
     values (gen_random_uuid(), $1, $2, $3, 'CASH', $4, 'APPROVED', $5)`,
    [h.tenantId, reservationId, kind, amount, approvedAt],
  );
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

describe('loadKpiDataset', () => {
  it('lê noites vendidas, no-show com retenção, bloqueios, consumos e caixa do período', async () => {
    const h = await hotel('full');
    const [r1, r2] = h.rooms as [string, string];

    // Estadia concluída, 2 noites no período, snapshot no formato curto antigo.
    const out = await book(h, r1, '2034-05-02', '2034-05-04', 'CHECKED_OUT');
    await owner.query('update stay set price_breakdown = $2 where reservation_id = $1', [
      out.reservationId,
      JSON.stringify([
        { date: '2034-05-02', price: 30000 },
        { date: '2034-05-03', price: 31000 },
      ]),
    ]);
    // No-show com sinal retido conta; sem pagamento não conta; cancelada não conta.
    const kept = await book(h, r2, '2034-05-05', '2034-05-06', 'NO_SHOW');
    await owner.query(`update reservation set channel = 'BOOKING' where id = $1`, [
      kept.reservationId,
    ]);
    await pay(h, kept.reservationId, 10000, '2034-04-20T12:00:00Z');
    await book(h, r2, '2034-05-07', '2034-05-08', 'NO_SHOW');
    await book(h, r2, '2034-05-03', '2034-05-04', 'CANCELLED');
    // Estadia que atravessa o fim do período: só a noite de 10/05 entra.
    await book(h, r2, '2034-05-10', '2034-05-12', 'CONFIRMED');

    // Manutenção: 2 noites + 1 dentro do período; externo: 1 noite dentro.
    for (const [room, kind, start, end] of [
      [r1, 'MAINTENANCE', '2034-05-07', '2034-05-09'],
      [r1, 'MAINTENANCE', '2034-05-10', '2034-05-15'],
      [r2, 'EXTERNAL', '2034-05-08', '2034-05-09'],
      [r2, 'EXTERNAL', '2034-04-20', '2034-04-25'],
    ] as const) {
      await owner.query(
        `insert into block (id, tenant_id, room_id, kind, start_date, end_date)
         values (gen_random_uuid(), $1, $2, $3, $4, $5)`,
        [h.tenantId, room, kind, start, end],
      );
    }

    // Caixa: 01/05 02:00 UTC ainda é 30/04 em São Paulo (fora); 03/05 entra; estorno subtrai.
    await pay(h, out.reservationId, 7000, '2034-05-01T02:00:00Z', 'BALANCE');
    await pay(h, out.reservationId, 61000, '2034-05-03T15:00:00Z', 'BALANCE');
    await pay(h, out.reservationId, 5000, '2034-05-04T15:00:00Z', 'REFUND');
    await pay(h, out.reservationId, 9000, '2034-05-11T04:00:00Z', 'BALANCE'); // 11/05 01:00 SP

    // Consumos: um no período, um estornado, um fora.
    for (const [amount, createdAt, voided] of [
      [3000, '2034-05-03T15:00:00Z', false],
      [4000, '2034-05-03T16:00:00Z', true],
      [5000, '2034-05-11T03:30:00Z', false], // 11/05 00:30 SP: fora
    ] as const) {
      await owner.query(
        `insert into folio_item (id, tenant_id, reservation_id, description, quantity, unit_price,
           amount, created_by, created_at, voided_at, voided_by, void_reason)
         values (gen_random_uuid(), $1, $2, 'Água', 1, $3, $3, 'teste', $4, $5, $6, $7)`,
        [
          h.tenantId,
          out.reservationId,
          amount,
          createdAt,
          voided ? createdAt : null,
          voided ? 'teste' : null,
          voided ? 'lançado errado' : null,
        ],
      );
    }

    const d = await loadKpiDataset(h.manager, h.slug, { from: FROM, to: TO }, NOW);

    expect(d.from).toBe(FROM);
    expect(d.to).toBe(TO);
    expect(d.activeRooms).toBe(2);
    expect(d.maintenanceNights).toBe(3);
    expect(d.externalNights).toBe(1);
    const sold = [...d.roomNights].sort((a, b) => a.date.localeCompare(b.date));
    expect(sold.map((n) => [n.date, n.amount, n.channel, n.sold])).toEqual([
      ['2034-05-02', 30000, 'DESK', true],
      ['2034-05-03', 31000, 'DESK', true],
      ['2034-05-05', 25000, 'BOOKING', true],
      ['2034-05-10', 25000, 'DESK', true],
    ]);
    expect(d.extras).toEqual([{ date: '2034-05-03', amount: 3000 }]);
    expect(d.cash.sort((a, b) => b.amount - a.amount)).toEqual([
      { amount: 61000, isRefund: false, method: 'CASH', date: '2034-05-03', code: out.code },
      { amount: 5000, isRefund: true, method: 'CASH', date: '2034-05-04', code: out.code },
    ]);
    expect(computeKpis(d).cashByMethod).toContainEqual({ method: 'CASH', total: 56000, count: 1 });
    const request = (headers: Headers) =>
      new Request(`http://localhost/${h.slug}/indicadores/exportar?de=2034-05-01&ate=2034-05-10`, {
        headers,
      });
    const ctx = { params: Promise.resolve({ tenantSlug: h.slug }) };
    const response = await exportCsv(request(h.manager), ctx);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(response.headers.get('content-disposition')).toContain(
      'indicadores-2034-05-01-2034-05-10.csv',
    );
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(new TextDecoder().decode(bytes)).toContain(
      '"Por meio";"CASH";"2034-05-01";"2034-05-10";"";1;56000',
    );
    for (const who of [h.desk, h.cleaning]) {
      expect((await exportCsv(request(who), ctx)).status).toBe(403);
    }
    expect(d.byDay).toContainEqual({ date: '2034-05-08', maintenance: 1, external: 1 });
  });

  it('saída antecipada cobrada: diárias não usadas são receita, mas não noite vendida', async () => {
    const h = await hotel('early');
    const [r1, r2] = h.rooms as [string, string];
    const sp = (date: string, time: string) => {
      const at = new Date(`${date}T${time}:00-03:00`);
      return { now: () => at };
    };
    const payAll = async (reservationId: string) => {
      const { rows } = await owner.query<{ total: number }>(
        'select total from reservation where id = $1',
        [reservationId],
      );
      await recordDeskPayment(h.headers, h.slug, {
        reservationId,
        method: 'CASH',
        kind: 'BALANCE',
        amount: rows[0]!.total,
      });
    };

    // 28/11–05/12 (7 noites, R$ 100,00 a R$ 160,00), sai em 30/11 cobrando tudo (padrão).
    const { reservationId: early } = await createDeskReservation(h.headers, h.slug, {
      guest: { name: 'Joana Lima' },
      stays: [
        {
          roomId: r1,
          ratePlanId: h.ratePlanId,
          checkIn: '2034-11-28',
          checkOut: '2034-12-05',
          adults: 2,
        },
      ],
    });
    const priced = eachNight('2034-11-28' as LocalDate, '2034-12-05' as LocalDate).map(
      (date, i) => ({ date, total: 10000 + i * 1000 }),
    );
    await owner.query('update stay set price_breakdown = $2 where reservation_id = $1', [
      early,
      JSON.stringify(priced),
    ]);
    await checkIn(h.headers, h.slug, { reservationId: early }, sp('2034-11-28', '15:00'));
    await payAll(early);
    await checkOut(h.headers, h.slug, { reservationId: early }, sp('2034-11-30', '10:00'));

    // Outro hóspede no mesmo quarto, 01–03/12 (o quarto foi liberado).
    const second = await book(h, r1, '2034-12-01', '2034-12-03', 'CONFIRMED');

    // Sai no próprio dia da entrada, cobrando: a estadia inteira é liberada.
    const { reservationId: sameDay } = await createDeskReservation(h.headers, h.slug, {
      guest: { name: 'Pedro Alves' },
      stays: [
        {
          roomId: r2,
          ratePlanId: h.ratePlanId,
          checkIn: '2034-12-10',
          checkOut: '2034-12-12',
          adults: 2,
        },
      ],
    });
    await owner.query('update stay set price_breakdown = $2 where reservation_id = $1', [
      sameDay,
      JSON.stringify([
        { date: '2034-12-10', total: 20000 },
        { date: '2034-12-11', total: 20000 },
      ]),
    ]);
    await checkIn(h.headers, h.slug, { reservationId: sameDay }, sp('2034-12-10', '15:00'));
    await payAll(sameDay);
    await checkOut(h.headers, h.slug, { reservationId: sameDay }, sp('2034-12-10', '18:00'));

    const nov = await loadKpiDataset(
      h.manager,
      h.slug,
      { from: '2034-11-01', to: '2034-12-01' },
      NOW,
    );
    expect(nov.roomNights.map((n) => [n.date, n.amount, n.sold])).toEqual([
      ['2034-11-28', 10000, true],
      ['2034-11-29', 11000, true],
      ['2034-11-30', 12000, false],
    ]);
    const novKpis = computeKpis(nov);
    expect(novKpis.soldNights).toBe(2);
    expect(novKpis.roomsRevenue).toBe(33000);

    const dec = await loadKpiDataset(
      h.manager,
      h.slug,
      { from: '2034-12-01', to: '2035-01-01' },
      NOW,
    );
    const byReservation = (id: string) =>
      dec.roomNights
        .filter((n) => n.reservationId === id)
        .sort((a, b) => a.date.localeCompare(b.date))
        .map((n) => [n.date, n.amount, n.sold]);
    expect(byReservation(early)).toEqual([
      ['2034-12-01', 13000, false],
      ['2034-12-02', 14000, false],
      ['2034-12-03', 15000, false],
      ['2034-12-04', 16000, false],
    ]);
    expect(byReservation(second.reservationId)).toEqual([
      ['2034-12-01', 25000, true],
      ['2034-12-02', 25000, true],
    ]);
    expect(byReservation(sameDay)).toEqual([
      ['2034-12-10', 20000, false],
      ['2034-12-11', 20000, false],
    ]);
    const decKpis = computeKpis(dec);
    expect(decKpis.soldNights).toBe(2);
    expect(decKpis.roomsRevenue).toBe(58000 + 50000 + 40000);
    // 01/12: um quarto vendido (o segundo hóspede) de dois, sem contar a noite cobrada.
    expect(decKpis.occupancyByDay[0]).toEqual({ date: '2034-12-01', pct: 0.5 });
    expect(decKpis.occupancyByDay.every((d) => d.pct <= 1)).toBe(true);
  });

  it('Limpeza e Recepção não veem os indicadores', async () => {
    const h = await hotel('deny');
    for (const who of [h.cleaning, h.desk]) {
      await expect(loadKpiDataset(who, h.slug, { from: FROM, to: TO }, NOW)).rejects.toThrow(
        ForbiddenError,
      );
    }
  });

  it('período invertido ou maior que 366 dias é recusado', async () => {
    const h = await hotel('range');
    for (const period of [
      { from: '2034-05-10', to: '2034-05-01' },
      { from: '2033-01-01', to: '2034-01-03' },
    ]) {
      await expect(loadKpiDataset(h.headers, h.slug, period, NOW)).rejects.toThrow(ZodError);
    }
  });
});

describe('loadTodayMovements', () => {
  it('lista chegadas e saídas de hoje no fuso do hotel, com o código da reserva', async () => {
    const h = await hotel('today');
    const [r1, r2] = h.rooms as [string, string];
    const arriving = await book(h, r1, '2034-05-20', '2034-05-22', 'CONFIRMED');
    const leaving = await book(h, r2, '2034-05-18', '2034-05-20', 'CHECKED_IN');
    await book(h, r2, '2034-05-20', '2034-05-21', 'CANCELLED');

    const today = await loadTodayMovements(h.headers, h.slug, NOW);
    expect(today.arrivals.map((a) => a.code)).toEqual([arriving.code]);
    expect(today.departures.map((a) => a.code)).toEqual([leaving.code]);
    expect(today.arrivals[0]!.guestName).toBe('Joana Lima');

    await owner.query('update stay set children = 1 where reservation_id = $1', [
      leaving.reservationId,
    ]);
    const operational = await loadToday(h.desk, h.slug, NOW);
    expect(operational.arrivals).toEqual(today.arrivals);
    expect(operational.departures).toEqual(today.departures);
    expect(operational.inHouse).toEqual([{ ...today.departures[0], adults: 2, children: 1 }]);
    expect(operational.adults).toBe(2);
    expect(operational.children).toBe(1);
    const filter = async (
      movement: 'chegando' | 'hospedadas' | 'saindo',
      q?: string,
      awaitingDeposit = false,
    ) =>
      (
        await searchReservations(
          h.desk,
          h.slug,
          { movement, q, awaitingDeposit },
          { now: () => NOW },
        )
      ).items.map((r) => r.code);
    expect(await filter('chegando')).toEqual([arriving.code]);
    expect(await filter('saindo')).toEqual([leaving.code]);
    expect(await filter('hospedadas', 'Joana')).toEqual([leaving.code]);
    expect(await filter('hospedadas', arriving.code)).toEqual([]);
    expect(await filter('chegando', undefined, true)).toEqual([]);
    await expect(loadToday(h.cleaning, h.slug, NOW)).rejects.toThrow(ForbiddenError);
    await expect(loadTodayMovements(h.desk, h.slug, NOW)).rejects.toThrow(ForbiddenError);
  });
});
