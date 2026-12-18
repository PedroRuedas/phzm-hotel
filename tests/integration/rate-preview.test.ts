import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ZodError } from 'zod';

import { createRoomType } from '@/modules/inventory/inventory';
import { getRatePreview } from '@/modules/rates/preview';
import { createPriceRule, createRatePlan } from '@/modules/rates/rates';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { ForbiddenError, NotFoundError } from '@/server/auth/errors';
import { db } from '@/server/db/client';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { deleteTenantBySlugAsOwner } from '../setup/factories';

const PASSWORD = 'senha-super-segura';
const tag = randomUUID().slice(0, 8);
const slug = `previa-${tag}`;
let owner: pg.Client;
let headers: Headers;
let tenantId: string;

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
  const email = `previa-${tag}@example.com`;
  ({ tenantId } = await registerHotel({
    acceptTerms: true,
    ownerName: 'Lúcia Barros',
    email,
    password: PASSWORD,
    hotelName: `Pousada prévia ${tag}`,
    slug,
  }));
  headers = await signInHeaders(email, PASSWORD);
});

afterAll(async () => {
  await deleteTenantBySlugAsOwner(owner, slug);
  await owner.query(`delete from "user" where email like $1`, [`previa-%${tag}@example.com`]);
  await owner.end();
  await db.$disconnect();
});

describe('getRatePreview', () => {
  it('preço de cada noite do mês para 2 adultos, com a regra de fim de semana', async () => {
    const { id: roomTypeId } = await createRoomType(headers, slug, {
      name: 'Suíte Mar',
      baseOccupancy: 2,
      maxOccupancy: 3,
      basePrice: 25000,
      extraAdultPrice: 8000,
    });
    await createPriceRule(headers, slug, {
      roomTypeId,
      kind: 'WEEKEND',
      name: 'Fim de semana',
      amount: 32000,
    });

    const preview = await getRatePreview(headers, slug, { roomTypeId, month: '2030-01' });

    expect(preview.month).toBe('2030-01');
    expect(preview.adults).toBe(2);
    expect(preview.ratePlan.name).toBe('Tarifa padrão');
    expect(preview.nights).toHaveLength(31);
    expect(preview.nights[0]!.date).toBe('2030-01-01');
    expect(preview.nights.at(-1)!.date).toBe('2030-01-31');
    const byDate = new Map<string, (typeof preview.nights)[number]>(
      preview.nights.map((n) => [n.date, n]),
    );
    // 2030-01-04 é sexta; 2030-01-02, quarta. Sem extra: 2 adultos = ocupação base.
    expect(byDate.get('2030-01-04')).toMatchObject({ total: 32000, ruleName: 'Fim de semana' });
    expect(byDate.get('2030-01-05')!.total).toBe(32000);
    expect(byDate.get('2030-01-02')).toMatchObject({ total: 25000, ruleName: null });
  });

  it('usa o plano pedido (com desconto) e cai para 1 adulto se o tipo só aceita 1', async () => {
    const { id: roomTypeId } = await createRoomType(headers, slug, {
      name: 'Solteiro',
      baseOccupancy: 1,
      maxOccupancy: 1,
      basePrice: 10000,
    });
    const { id: ratePlanId } = await createRatePlan(headers, slug, {
      roomTypeId,
      name: 'Antecipada',
      discountPct: 10,
      cancellationPolicy: { kind: 'NON_REFUNDABLE', freeUntilDays: 0, refundPctAfter: 0 },
    });
    const preview = await getRatePreview(headers, slug, {
      roomTypeId,
      ratePlanId,
      month: '2030-02',
    });
    expect(preview.adults).toBe(1);
    expect(preview.ratePlan.name).toBe('Antecipada');
    expect(preview.nights).toHaveLength(28);
    expect(preview.nights[0]!.total).toBe(9000);
  });

  it('sem mês, mostra o mês de hoje no fuso do hotel', async () => {
    const { rows } = await owner.query<{ id: string }>(
      'select id from room_type where tenant_id = $1 limit 1',
      [tenantId],
    );
    const preview = await getRatePreview(headers, slug, { roomTypeId: rows[0]!.id });
    expect(preview.today.slice(0, 7)).toBe(preview.month);
  });

  it('recusa mês inválido, tipo de outro hotel e papel sem settings.manage', async () => {
    const { rows } = await owner.query<{ id: string }>(
      'select id from room_type where tenant_id = $1 limit 1',
      [tenantId],
    );
    const roomTypeId = rows[0]!.id;
    await expect(getRatePreview(headers, slug, { roomTypeId, month: '2030-13' })).rejects.toThrow(
      ZodError,
    );
    await expect(
      getRatePreview(headers, slug, { roomTypeId: randomUUID(), month: '2030-01' }),
    ).rejects.toThrow(NotFoundError);

    const email = `previa-fd-${tag}@example.com`;
    const res = await getAuth().api.signUpEmail({
      body: { name: 'Recepção', email, password: PASSWORD },
    });
    await owner.query(
      `insert into member (id, organization_id, user_id, role, created_at)
       values (gen_random_uuid(), $1, $2, 'front_desk', now())`,
      [tenantId, res.user.id],
    );
    const fd = await signInHeaders(email, PASSWORD);
    await expect(getRatePreview(fd, slug, { roomTypeId, month: '2030-01' })).rejects.toThrow(
      ForbiddenError,
    );
  });
});
