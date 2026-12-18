import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ZodError } from 'zod';

import { createRoomType } from '@/modules/inventory/inventory';
import { reservationBalance } from '@/modules/reservations/balance';
import {
  addFolioItem,
  recentChargeDescriptions,
  voidFolioItem,
} from '@/modules/reservations/charges';
import { createDeskReservation } from '@/modules/reservations/desk';
import { getReservationFolio, searchReservations } from '@/modules/reservations/folio';
import { getMapView } from '@/modules/reservations/map-view';
import { recordDeskPayment } from '@/modules/reservations/payments';
import { InvalidTransitionError } from '@/modules/reservations/shared';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { ForbiddenError } from '@/server/auth/errors';
import { db } from '@/server/db/client';
import { withTenant } from '@/server/db/tenant';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomAsOwner, deleteTenantAsOwner } from '../setup/factories';

const PASSWORD = 'senha-super-segura';
let owner: pg.Client;
const tenants: string[] = [];

interface Hotel {
  tenantId: string;
  userId: string;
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

// Slugs `hotel-chg-*` com sufixo aleatório: o banco de teste é compartilhado.
async function hotel(tag: string): Promise<Hotel> {
  const suffix = `chg-${tag}-${randomUUID().slice(0, 6)}`;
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
    userId: reg.userId,
    slug,
    headers,
    desk: await member(reg.tenantId, `${suffix}-recepcao`, 'front_desk'),
    cleaning: await member(reg.tenantId, `${suffix}-limpeza`, 'housekeeping'),
    roomTypeId: type.id,
    ratePlanId: rows[0]!.id,
  };
}

/** Reserva de 2 noites a 25000 (total 50000), confirmada pelo balcão. */
async function reservation(h: Hotel) {
  const roomId = (await createRoomAsOwner(owner, h.tenantId, h.roomTypeId)).id;
  return createDeskReservation(h.headers, h.slug, {
    guest: { name: 'João da Silva' },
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
}

function balance(h: Hotel, reservationId: string) {
  return withTenant(h.tenantId, (tx) => reservationBalance(tx, h.tenantId, reservationId));
}

const water = (reservationId: string) => ({
  reservationId,
  description: 'Água mineral',
  quantity: 2,
  unitPrice: 1200,
});
const dinner = (reservationId: string) => ({
  reservationId,
  description: 'Jantar',
  quantity: 1,
  unitPrice: 3000,
});

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  for (const id of tenants) await deleteTenantAsOwner(owner, id);
  await owner.end();
  await db.$disconnect();
});

describe('consumos na conta', () => {
  it('lança, lê como app, estorna e recusa o segundo estorno', async () => {
    const h = await hotel('flow');
    const { reservationId, code } = await reservation(h);

    const first = await addFolioItem(h.desk, h.slug, water(reservationId));
    const second = await addFolioItem(h.headers, h.slug, dinner(reservationId));
    expect(await balance(h, reservationId)).toEqual({
      total: 50000,
      extras: 5400,
      paid: 0,
      balance: 55400,
    });

    // Leitura pelo papel da aplicação (com RLS), pela ficha: prova o grant da tabela.
    const folio = await getReservationFolio(h.desk, h.slug, code);
    expect(folio.items.map((i) => [i.description, i.quantity, i.unitPrice, i.amount])).toEqual([
      ['Água mineral', 2, 1200, 2400],
      ['Jantar', 1, 3000, 3000],
    ]);
    expect(folio.balance.extras).toBe(5400);

    await voidFolioItem(h.headers, h.slug, { itemId: second.itemId, reason: 'Lançado errado' });
    expect((await balance(h, reservationId)).extras).toBe(2400);
    const after = await getReservationFolio(h.headers, h.slug, code);
    expect(after.items.find((i) => i.id === second.itemId)).toMatchObject({
      voided: true,
      voidReason: 'Lançado errado',
    });

    await expect(
      voidFolioItem(h.headers, h.slug, { itemId: second.itemId, reason: 'De novo' }),
    ).rejects.toBeInstanceOf(InvalidTransitionError);
    expect((await balance(h, reservationId)).extras).toBe(2400);

    const { rows: audit } = await owner.query<{ action: string; entity_id: string }>(
      `select action, entity_id from audit_log
        where tenant_id = $1 and action like 'folio.%' order by created_at`,
      [h.tenantId],
    );
    expect(audit).toEqual([
      { action: 'folio.item_added', entity_id: first.itemId },
      { action: 'folio.item_added', entity_id: second.itemId },
      { action: 'folio.item_voided', entity_id: second.itemId },
    ]);
  });

  it('a Limpeza não lança nem estorna', async () => {
    const h = await hotel('perm');
    const { reservationId } = await reservation(h);
    await expect(addFolioItem(h.cleaning, h.slug, water(reservationId))).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    const { itemId } = await addFolioItem(h.headers, h.slug, water(reservationId));
    await expect(
      voidFolioItem(h.cleaning, h.slug, { itemId, reason: 'Sem permissão' }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect((await balance(h, reservationId)).extras).toBe(2400);
  });

  it('só lança em reserva confirmada ou em hospedagem', async () => {
    const h = await hotel('status');
    const { reservationId } = await reservation(h);
    await owner.query(`update reservation set status = 'CHECKED_OUT' where id = $1`, [
      reservationId,
    ]);
    await expect(addFolioItem(h.headers, h.slug, water(reservationId))).rejects.toBeInstanceOf(
      InvalidTransitionError,
    );
    await owner.query(`update reservation set status = 'CHECKED_IN' where id = $1`, [
      reservationId,
    ]);
    await expect(addFolioItem(h.headers, h.slug, water(reservationId))).resolves.toBeDefined();
  });

  it('valida quantidade, preço e descrição e grava amount = quantidade × preço', async () => {
    const h = await hotel('zod');
    const { reservationId } = await reservation(h);
    for (const bad of [
      { quantity: 0 },
      { quantity: 100 },
      { quantity: 1.5 },
      { unitPrice: 0 },
      { unitPrice: 10_000_001 },
      { description: '   ' },
      { description: 'x'.repeat(81) },
    ]) {
      await expect(
        addFolioItem(h.headers, h.slug, { ...water(reservationId), ...bad }),
      ).rejects.toBeInstanceOf(ZodError);
    }
    await expect(
      addFolioItem(h.headers, h.slug, {
        ...water(reservationId),
        // Valor enviado pelo cliente é ignorado: o serviço calcula.
        amount: 1,
      } as Parameters<typeof addFolioItem>[2]),
    ).resolves.toBeDefined();
    const { rows } = await owner.query<{ amount: number }>(
      'select amount from folio_item where reservation_id = $1',
      [reservationId],
    );
    expect(rows).toEqual([{ amount: 2400 }]);
    await expect(
      voidFolioItem(h.headers, h.slug, { itemId: randomUUID(), reason: 'ab' }),
    ).rejects.toBeInstanceOf(ZodError);
  });

  it('recordDeskPayment: overpaid só quando pago > total + extras', async () => {
    const h = await hotel('over');
    const { reservationId } = await reservation(h);
    await addFolioItem(h.headers, h.slug, water(reservationId));
    await addFolioItem(h.headers, h.slug, dinner(reservationId));
    const pay = (amount: number) =>
      recordDeskPayment(h.headers, h.slug, {
        reservationId,
        method: 'CASH',
        kind: 'BALANCE',
        amount,
      });
    expect((await pay(50000)).overpaid).toBe(false);
    expect((await pay(5400)).overpaid).toBe(false);
    expect((await balance(h, reservationId)).balance).toBe(0);
    expect((await pay(1)).overpaid).toBe(true);
  });

  it('mapa e lista mostram o mesmo saldo da reserva sozinha', async () => {
    const h = await hotel('views');
    const { reservationId, code } = await reservation(h);
    await addFolioItem(h.headers, h.slug, water(reservationId));
    await recordDeskPayment(h.headers, h.slug, {
      reservationId,
      method: 'CASH',
      kind: 'DEPOSIT',
      amount: 10000,
    });
    const single = (await balance(h, reservationId)).balance;
    expect(single).toBe(42400);

    const list = await searchReservations(h.headers, h.slug, { q: code });
    expect(list.items.map((i) => i.balance)).toEqual([single]);

    const map = await getMapView(h.headers, h.slug, { from: '2034-02-09', days: 14 });
    const bar = map.bars.find((b) => b.reservation?.id === reservationId);
    expect(bar?.reservation?.balance).toBe(single);
  });

  it('atalhos: as últimas 10 descrições distintas, sem as estornadas', async () => {
    const h = await hotel('recent');
    const { reservationId } = await reservation(h);
    for (let i = 1; i <= 12; i++) {
      await addFolioItem(h.headers, h.slug, {
        ...water(reservationId),
        description: `Item ${i}`,
      });
    }
    await addFolioItem(h.headers, h.slug, { ...water(reservationId), description: 'Item 12' });
    const { itemId } = await addFolioItem(h.headers, h.slug, {
      ...water(reservationId),
      description: 'Engano',
    });
    await voidFolioItem(h.headers, h.slug, { itemId, reason: 'Lançado errado' });
    const recent = await withTenant(h.tenantId, (tx) => recentChargeDescriptions(tx, h.tenantId));
    expect(recent).toEqual([
      'Item 12',
      'Item 11',
      'Item 10',
      'Item 9',
      'Item 8',
      'Item 7',
      'Item 6',
      'Item 5',
      'Item 4',
      'Item 3',
    ]);
  });
});
