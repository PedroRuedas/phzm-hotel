import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ZodError } from 'zod';

import type { LocalDate } from '@/lib/dates';
import { createRoomType, deleteRoomType, DuplicateNameError } from '@/modules/inventory/inventory';
import {
  CANCELLATION_TEMPLATES,
  CancellationPolicy,
  addHoliday,
  createPriceRule,
  createRatePlan,
  deletePriceRule,
  getPricingContext,
  listHolidays,
  listPriceRules,
  listRatePlans,
  removeHoliday,
  updateRatePlan,
} from '@/modules/rates/rates';
import { quoteStay } from '@/modules/rates/quote';
import { registerHotel } from '@/modules/tenants/register-hotel';
import { getAuth } from '@/server/auth/auth';
import { ForbiddenError, NotFoundError } from '@/server/auth/errors';
import { db } from '@/server/db/client';
import { withTenant } from '@/server/db/tenant';

import { signInHeaders } from '../setup/auth';
import { ownerUrl } from '../setup/db';
import { createRoomTypeAsOwner } from '../setup/factories';

const PASSWORD = 'senha-super-segura';
let owner: pg.Client;

beforeAll(async () => {
  owner = new pg.Client(ownerUrl());
  await owner.connect();
});

afterAll(async () => {
  await owner.end();
  await db.$disconnect();
});

// Slugs `tarifas-*`: o banco de teste é compartilhado entre os arquivos.
async function hotel(tag: string) {
  const email = `tarifas-${tag}@example.com`;
  const slug = `hotel-tarifas-${tag}`;
  const result = await registerHotel({
    ownerName: 'Maria Souza',
    email,
    password: PASSWORD,
    hotelName: `Hotel tarifas ${tag}`,
    slug,
  });
  return { ...result, slug, headers: await signInHeaders(email, PASSWORD) };
}

async function member(tag: string, tenantId: string, role: string) {
  const email = `tarifas-${tag}@example.com`;
  const res = await getAuth().api.signUpEmail({ body: { name: tag, email, password: PASSWORD } });
  await owner.query(
    `insert into member (id, organization_id, user_id, role, created_at) values (gen_random_uuid(), $1, $2, $3, now())`,
    [tenantId, res.user.id, role],
  );
  return signInHeaders(email, PASSWORD);
}

const typeInput = { name: 'Standard', baseOccupancy: 2, maxOccupancy: 3, basePrice: 20000 };
const d = (s: string) => s as LocalDate;

/** Insere uma price_rule crua pela conexão owner (ignora RLS e o Zod). */
function insertRule(tenantId: string, roomTypeId: string, cols: Record<string, unknown>) {
  const row: Record<string, unknown> = {
    kind: 'HOLIDAY',
    name: 'cru',
    amount: 10000,
    pct_adjust: null,
    ...cols,
  };
  const keys = Object.keys(row);
  return owner.query(
    `insert into price_rule (id, tenant_id, room_type_id, ${keys.join(', ')})
     values (gen_random_uuid(), $1, $2, ${keys.map((_, i) => `$${i + 3}`).join(', ')})`,
    [tenantId, roomTypeId, ...keys.map((k) => row[k])],
  );
}

describe('rates', () => {
  it('new room type gets default flexible rate plan', async () => {
    const h = await hotel('a');
    const type = await createRoomType(h.headers, h.slug, typeInput);
    const plans = await listRatePlans(h.headers, h.slug, type.id);
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({
      name: 'Tarifa padrão',
      discountPct: 0,
      active: true,
      publicVisible: true,
      cancellationPolicy: { kind: 'FLEXIBLE', freeUntilDays: 1, refundPctAfter: 0 },
    });
    const audit = await owner.query(
      `select entity_id from audit_log where tenant_id = $1 and action = 'rate_plan.created'`,
      [h.tenantId],
    );
    expect(audit.rows).toEqual([{ entity_id: plans[0]!.id }]);
  });

  it('cancellation templates and CancellationPolicy schema', () => {
    expect(CANCELLATION_TEMPLATES).toEqual({
      FLEXIBLE: { kind: 'FLEXIBLE', freeUntilDays: 1, refundPctAfter: 0 },
      MODERATE: { kind: 'MODERATE', freeUntilDays: 7, refundPctAfter: 50 },
      NON_REFUNDABLE: { kind: 'NON_REFUNDABLE', freeUntilDays: 0, refundPctAfter: 0 },
    });
    expect(() =>
      CancellationPolicy.parse({ kind: 'MODERATE', freeUntilDays: 7, refundPctAfter: 101 }),
    ).toThrow(ZodError);
    expect(() =>
      CancellationPolicy.parse({ kind: 'MODERATE', freeUntilDays: -1, refundPctAfter: 50 }),
    ).toThrow(ZodError);
    expect(() =>
      CancellationPolicy.parse({ kind: 'MODERATE', freeUntilDays: 1.5, refundPctAfter: 50 }),
    ).toThrow(ZodError);
    expect(() =>
      CancellationPolicy.parse({ kind: 'OTHER', freeUntilDays: 1, refundPctAfter: 0 }),
    ).toThrow(ZodError);
  });

  it('createRatePlan with template; duplicate name → friendly error; front_desk forbidden', async () => {
    const h = await hotel('b');
    const type = await createRoomType(h.headers, h.slug, typeInput);
    const plan = await createRatePlan(h.headers, h.slug, {
      roomTypeId: type.id,
      name: 'Não reembolsável',
      discountPct: 10,
      cancellationPolicy: CANCELLATION_TEMPLATES.NON_REFUNDABLE,
    });
    const plans = await listRatePlans(h.headers, h.slug, type.id);
    expect(plans.map((p) => p.name)).toEqual(['Tarifa padrão', 'Não reembolsável']);
    expect(plans.find((p) => p.id === plan.id)).toMatchObject({ discountPct: 10 });

    const err = await createRatePlan(h.headers, h.slug, {
      roomTypeId: type.id,
      name: 'Não reembolsável',
      cancellationPolicy: CANCELLATION_TEMPLATES.FLEXIBLE,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DuplicateNameError);
    expect((err as Error).message).toBe(
      'Já existe um plano com esse nome para este tipo de quarto.',
    );

    const fd = await member('b-fd', h.tenantId, 'front_desk');
    await expect(
      createRatePlan(fd, h.slug, {
        roomTypeId: type.id,
        name: 'X',
        cancellationPolicy: CANCELLATION_TEMPLATES.FLEXIBLE,
      }),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('createRatePlan rejects discountPct out of 0..100 or fractional (Zod) and DB CHECK', async () => {
    const h = await hotel('c');
    const type = await createRoomType(h.headers, h.slug, typeInput);
    const base = {
      roomTypeId: type.id,
      name: 'P',
      cancellationPolicy: CANCELLATION_TEMPLATES.FLEXIBLE,
    };
    for (const discountPct of [-1, 101, 5.5]) {
      await expect(
        createRatePlan(h.headers, h.slug, { ...base, discountPct }),
      ).rejects.toBeInstanceOf(ZodError);
    }
    await expect(
      createRatePlan(h.headers, h.slug, {
        ...base,
        cancellationPolicy: { kind: 'FLEXIBLE', freeUntilDays: 1, refundPctAfter: 150 },
      }),
    ).rejects.toBeInstanceOf(ZodError);

    const insert = (pct: number) =>
      owner.query(
        `insert into rate_plan (id, tenant_id, room_type_id, name, discount_pct, cancellation_policy)
         values (gen_random_uuid(), $1, $2, gen_random_uuid()::text, $3, '{}')`,
        [h.tenantId, type.id, pct],
      );
    await expect(insert(-1)).rejects.toThrow(/rate_plan_discount_pct_check/);
    await expect(insert(101)).rejects.toThrow(/rate_plan_discount_pct_check/);
  });

  it('createRatePlan for another tenant room type → NotFoundError', async () => {
    const a = await hotel('d-a');
    const b = await hotel('d-b');
    const typeA = await createRoomTypeAsOwner(owner, a.tenantId);
    await expect(
      createRatePlan(b.headers, b.slug, {
        roomTypeId: typeA.id,
        name: 'X',
        cancellationPolicy: CANCELLATION_TEMPLATES.FLEXIBLE,
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('partial updateRatePlan keeps fields not sent; audit lists only sent keys', async () => {
    const h = await hotel('e');
    const type = await createRoomType(h.headers, h.slug, typeInput);
    const plan = await createRatePlan(h.headers, h.slug, {
      roomTypeId: type.id,
      name: 'Moderada',
      discountPct: 15,
      cancellationPolicy: CANCELLATION_TEMPLATES.MODERATE,
      active: false,
      publicVisible: false,
    });
    await updateRatePlan(h.headers, h.slug, { id: plan.id, name: 'Moderada 2' });

    const { rows } = await owner.query('select * from rate_plan where id = $1', [plan.id]);
    expect(rows[0]).toMatchObject({
      name: 'Moderada 2',
      discount_pct: 15,
      cancellation_policy: { kind: 'MODERATE', freeUntilDays: 7, refundPctAfter: 50 },
      active: false,
      public_visible: false,
    });
    const audit = await owner.query(
      `select metadata from audit_log where tenant_id = $1 and action = 'rate_plan.updated'`,
      [h.tenantId],
    );
    expect(audit.rows.map((r) => r.metadata)).toEqual([{ fields: ['name'] }]);

    await expect(
      updateRatePlan(h.headers, h.slug, { id: plan.id, discountPct: 120 }),
    ).rejects.toBeInstanceOf(ZodError);
  });

  it("updateRatePlan of another tenant's plan → NotFoundError", async () => {
    const a = await hotel('f-a');
    const b = await hotel('f-b');
    const type = await createRoomType(a.headers, a.slug, typeInput);
    const [plan] = await listRatePlans(a.headers, a.slug, type.id);
    await expect(
      updateRatePlan(b.headers, b.slug, { id: plan!.id, name: 'hack' }),
    ).rejects.toBeInstanceOf(NotFoundError);
    const { rows } = await owner.query('select name from rate_plan where id = $1', [plan!.id]);
    expect(rows[0].name).toBe('Tarifa padrão');
  });

  it('rule with both amount and pctAdjust → rejected (Zod and DB CHECK)', async () => {
    const h = await hotel('g');
    const type = await createRoomType(h.headers, h.slug, typeInput);
    await expect(
      createPriceRule(h.headers, h.slug, {
        roomTypeId: type.id,
        kind: 'HOLIDAY',
        name: 'Feriado',
        amount: 30000,
        pctAdjust: 20,
      }),
    ).rejects.toBeInstanceOf(ZodError);
    await expect(
      createPriceRule(h.headers, h.slug, { roomTypeId: type.id, kind: 'HOLIDAY', name: 'F' }),
    ).rejects.toBeInstanceOf(ZodError);

    await expect(insertRule(h.tenantId, type.id, { pct_adjust: 20 })).rejects.toThrow(
      /price_rule_amount_xor_pct_check/,
    );
    await expect(insertRule(h.tenantId, type.id, { amount: null })).rejects.toThrow(
      /price_rule_amount_xor_pct_check/,
    );
  });

  it('SEASON without dates → rejected (Zod and DB CHECK)', async () => {
    const h = await hotel('h');
    const type = await createRoomType(h.headers, h.slug, typeInput);
    for (const kind of ['SEASON', 'DATE_OVERRIDE'] as const) {
      await expect(
        createPriceRule(h.headers, h.slug, {
          roomTypeId: type.id,
          kind,
          name: 'Sem datas',
          amount: 30000,
        }),
      ).rejects.toBeInstanceOf(ZodError);
      await expect(
        createPriceRule(h.headers, h.slug, {
          roomTypeId: type.id,
          kind,
          name: 'Só início',
          amount: 30000,
          startDate: '2027-01-01',
        }),
      ).rejects.toBeInstanceOf(ZodError);
      await expect(insertRule(h.tenantId, type.id, { kind })).rejects.toThrow(
        /price_rule_window_required_check/,
      );
      await expect(
        insertRule(h.tenantId, type.id, { kind, start_date: '2027-01-01' }),
      ).rejects.toThrow(/price_rule_window_required_check/);
    }
  });

  it('end before start, negative amount, pct < -100, minStay < 1, bad weekdays → rejected (Zod and DB)', async () => {
    const h = await hotel('i');
    const type = await createRoomType(h.headers, h.slug, typeInput);
    const base = { roomTypeId: type.id, kind: 'SEASON' as const, name: 'Alta' };
    const window = { startDate: '2027-01-10', endDate: '2027-01-20' };
    const bad = [
      { ...base, amount: 100, startDate: '2027-01-10', endDate: '2027-01-09' },
      { ...base, ...window, amount: -1 },
      { ...base, ...window, pctAdjust: -101 },
      { ...base, ...window, pctAdjust: 10.5 },
      { ...base, ...window, amount: 100, minStay: 0 },
      { ...base, ...window, amount: 100, startDate: '2027-02-30' },
      { roomTypeId: type.id, kind: 'WEEKEND' as const, name: 'FDS', amount: 100, weekdays: [7] },
      { roomTypeId: type.id, kind: 'WEEKEND' as const, name: 'FDS', amount: 100, weekdays: [] },
    ];
    for (const input of bad) {
      await expect(createPriceRule(h.headers, h.slug, input)).rejects.toBeInstanceOf(ZodError);
    }

    const w = { kind: 'SEASON', start_date: '2027-01-10', end_date: '2027-01-20' };
    await expect(insertRule(h.tenantId, type.id, { ...w, end_date: '2027-01-09' })).rejects.toThrow(
      /price_rule_window_order_check/,
    );
    await expect(insertRule(h.tenantId, type.id, { ...w, amount: -1 })).rejects.toThrow(
      /price_rule_amount_check/,
    );
    await expect(
      insertRule(h.tenantId, type.id, { ...w, amount: null, pct_adjust: -101 }),
    ).rejects.toThrow(/price_rule_pct_adjust_check/);
    await expect(insertRule(h.tenantId, type.id, { ...w, min_stay: 0 })).rejects.toThrow(
      /price_rule_min_stay_check/,
    );
    await expect(insertRule(h.tenantId, type.id, { weekdays: [1, 7] })).rejects.toThrow(
      /price_rule_weekdays_check/,
    );
    await expect(
      insertRule(h.tenantId, type.id, { kind: 'WEEKEND', weekdays: [] }),
    ).rejects.toThrow(/price_rule_weekdays_check/);
    // -100 (de graça) é o limite válido.
    await expect(
      insertRule(h.tenantId, type.id, { ...w, amount: null, pct_adjust: -100 }),
    ).resolves.toBeDefined();
  });

  it('WEEKEND defaults to Friday and Saturday nights; create/delete audited', async () => {
    const h = await hotel('j');
    const type = await createRoomType(h.headers, h.slug, typeInput);
    const rule = await createPriceRule(h.headers, h.slug, {
      roomTypeId: type.id,
      kind: 'WEEKEND',
      name: 'Fim de semana',
      pctAdjust: 20,
    });
    const [listed] = await listPriceRules(h.headers, h.slug, type.id);
    expect(listed).toMatchObject({
      id: rule.id,
      weekdays: [5, 6],
      pctAdjust: 20,
      amount: null,
      startDate: null,
      endDate: null,
    });

    await deletePriceRule(h.headers, h.slug, rule.id);
    expect(await listPriceRules(h.headers, h.slug, type.id)).toEqual([]);
    await expect(deletePriceRule(h.headers, h.slug, rule.id)).rejects.toBeInstanceOf(NotFoundError);
    const audit = await owner.query(
      `select action from audit_log where tenant_id = $1 and entity = 'price_rule' order by created_at`,
      [h.tenantId],
    );
    expect(audit.rows.map((r) => r.action)).toEqual(['price_rule.created', 'price_rule.deleted']);
  });

  it("isolation: B cannot list A's rules", async () => {
    const a = await hotel('k-a');
    const b = await hotel('k-b');
    const type = await createRoomType(a.headers, a.slug, typeInput);
    const rule = await createPriceRule(a.headers, a.slug, {
      roomTypeId: type.id,
      kind: 'SEASON',
      name: 'Verão',
      startDate: '2027-01-01',
      endDate: '2027-02-28',
      pctAdjust: 30,
    });
    expect(await listPriceRules(a.headers, a.slug, type.id)).toHaveLength(1);
    expect(await listPriceRules(b.headers, b.slug, type.id)).toEqual([]);
    expect(await listRatePlans(b.headers, b.slug, type.id)).toEqual([]);
    await expect(deletePriceRule(b.headers, b.slug, rule.id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      createPriceRule(b.headers, b.slug, {
        roomTypeId: type.id,
        kind: 'HOLIDAY',
        name: 'x',
        amount: 1,
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
    const { rows } = await owner.query('select count(*)::int as n from price_rule where id = $1', [
      rule.id,
    ]);
    expect(rows[0].n).toBe(1);
  });

  it("composite FKs: rate_plan/price_rule cannot point to another tenant's room type", async () => {
    const a = await hotel('l-a');
    const b = await hotel('l-b');
    const typeA = await createRoomTypeAsOwner(owner, a.tenantId);
    await expect(
      owner.query(
        `insert into rate_plan (id, tenant_id, room_type_id, name, cancellation_policy)
         values (gen_random_uuid(), $1, $2, 'x', '{}')`,
        [b.tenantId, typeA.id],
      ),
    ).rejects.toThrow(/rate_plan_tenant_id_room_type_id_fkey/);
    await expect(insertRule(b.tenantId, typeA.id, {})).rejects.toThrow(
      /price_rule_tenant_id_room_type_id_fkey/,
    );
  });

  it('holiday unique per tenant', async () => {
    const a = await hotel('m-a');
    const b = await hotel('m-b');
    const hol = await addHoliday(a.headers, a.slug, { date: '2027-01-20', name: 'São Sebastião' });
    const err = await addHoliday(a.headers, a.slug, { date: '2027-01-20', name: 'Outro' }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(DuplicateNameError);
    expect((err as Error).message).toBe('Já existe um feriado nessa data.');
    // Outro hotel pode ter o mesmo feriado.
    await expect(
      addHoliday(b.headers, b.slug, { date: '2027-01-20', name: 'São Sebastião' }),
    ).resolves.toBeDefined();
    await expect(
      addHoliday(a.headers, a.slug, { date: '2027-13-01', name: 'x' }),
    ).rejects.toBeInstanceOf(ZodError);

    expect(await listHolidays(a.headers, a.slug)).toEqual([
      { id: hol.id, date: '2027-01-20', name: 'São Sebastião' },
    ]);
    await expect(removeHoliday(b.headers, b.slug, hol.id)).rejects.toBeInstanceOf(NotFoundError);
    await removeHoliday(a.headers, a.slug, hol.id);
    expect(await listHolidays(a.headers, a.slug)).toEqual([]);
    const audit = await owner.query(
      `select action from audit_log where tenant_id = $1 and entity = 'holiday' order by created_at`,
      [a.tenantId],
    );
    expect(audit.rows.map((r) => r.action)).toEqual(['holiday.added', 'holiday.removed']);
  });

  it('getPricingContext returns the shape quoteStay consumes', async () => {
    const h = await hotel('n');
    const type = await createRoomType(h.headers, h.slug, {
      ...typeInput,
      extraAdultPrice: 5000,
      extraChildPrice: 2000,
    });
    const [plan] = await listRatePlans(h.headers, h.slug, type.id);
    await updateRatePlan(h.headers, h.slug, { id: plan!.id, discountPct: 10 });
    const first = await createPriceRule(h.headers, h.slug, {
      roomTypeId: type.id,
      kind: 'HOLIDAY',
      name: 'Feriado A',
      amount: 30000,
      minStay: 2,
    });
    const second = await createPriceRule(h.headers, h.slug, {
      roomTypeId: type.id,
      kind: 'HOLIDAY',
      name: 'Feriado B',
      pctAdjust: 50,
    });
    // Regra de outro tipo não entra.
    const other = await createRoomType(h.headers, h.slug, { ...typeInput, name: 'Outro' });
    await createPriceRule(h.headers, h.slug, {
      roomTypeId: other.id,
      kind: 'HOLIDAY',
      name: 'Outro',
      amount: 1,
    });
    // Local dentro da janela (checkOut + 1 cobre a véspera) e fora dela.
    await addHoliday(h.headers, h.slug, { date: '2027-11-03', name: 'Local' });
    await addHoliday(h.headers, h.slug, { date: '2027-11-10', name: 'Fora' });

    const checkIn = d('2027-10-31');
    const checkOut = d('2027-11-03');
    const ctx = await withTenant(h.tenantId, (tx) =>
      getPricingContext(tx, {
        tenantId: h.tenantId,
        roomTypeId: type.id,
        ratePlanId: plan!.id,
        checkIn,
        checkOut,
      }),
    );
    expect(ctx.roomType).toEqual({
      basePrice: 20000,
      baseOccupancy: 2,
      maxOccupancy: 3,
      extraAdultPrice: 5000,
      extraChildPrice: 2000,
    });
    expect(ctx.ratePlan).toEqual({ id: plan!.id, discountPct: 10 });
    // Finados (02/11, nacional) e o local de 03/11 (dia do checkout: véspera da última noite).
    expect(ctx.holidays).toEqual(['2027-11-02', '2027-11-03']);
    expect(ctx.rules.map((r) => r.id)).toEqual([first.id, second.id]);
    expect(ctx.rules[0]).toEqual({
      id: first.id,
      kind: 'HOLIDAY',
      startDate: null,
      endDate: null,
      weekdays: [],
      amount: 30000,
      pctAdjust: null,
      minStay: 2,
      createdAt: expect.any(Date),
    });

    const quote = quoteStay({ ...ctx, checkIn, checkOut, adults: 2, children: 0 });
    expect(quote.nights.map((n) => n.ruleId)).toEqual([null, second.id, second.id]);
  });

  it('getPricingContext keeps rule order deterministic by created_at, id', async () => {
    const h = await hotel('o');
    const type = await createRoomType(h.headers, h.slug, typeInput);
    const [plan] = await listRatePlans(h.headers, h.slug, type.id);
    const ids = ['ffffffff-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'];
    for (const id of ids) {
      await owner.query(
        `insert into price_rule (id, tenant_id, room_type_id, kind, name, amount, created_at)
         values ($1, $2, $3, 'HOLIDAY', 'empate', 100, '2027-01-01T00:00:00Z')`,
        [id, h.tenantId, type.id],
      );
    }
    const ctx = await withTenant(h.tenantId, (tx) =>
      getPricingContext(tx, {
        tenantId: h.tenantId,
        roomTypeId: type.id,
        ratePlanId: plan!.id,
        checkIn: d('2027-03-01'),
        checkOut: d('2027-03-02'),
      }),
    );
    expect(ctx.rules.map((r) => r.id)).toEqual([...ids].sort());
  });

  it('getPricingContext: rate plan of another room type or another tenant → NotFoundError', async () => {
    const a = await hotel('p-a');
    const b = await hotel('p-b');
    const t1 = await createRoomType(a.headers, a.slug, typeInput);
    const t2 = await createRoomType(a.headers, a.slug, { ...typeInput, name: 'Suíte' });
    const [plan2] = await listRatePlans(a.headers, a.slug, t2.id);
    const args = { checkIn: d('2027-03-01'), checkOut: d('2027-03-02') };

    await expect(
      withTenant(a.tenantId, (tx) =>
        getPricingContext(tx, {
          ...args,
          tenantId: a.tenantId,
          roomTypeId: t1.id,
          ratePlanId: plan2!.id,
        }),
      ),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      withTenant(b.tenantId, (tx) =>
        getPricingContext(tx, {
          ...args,
          tenantId: b.tenantId,
          roomTypeId: t2.id,
          ratePlanId: plan2!.id,
        }),
      ),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('deleteRoomType without rooms also removes its rate plans and rules', async () => {
    const h = await hotel('q');
    const type = await createRoomType(h.headers, h.slug, typeInput);
    await createPriceRule(h.headers, h.slug, {
      roomTypeId: type.id,
      kind: 'HOLIDAY',
      name: 'F',
      amount: 1,
    });
    await deleteRoomType(h.headers, h.slug, type.id);
    const { rows } = await owner.query(
      `select (select count(*)::int from rate_plan where room_type_id = $1) as plans,
              (select count(*)::int from price_rule where room_type_id = $1) as rules`,
      [type.id],
    );
    expect(rows[0]).toEqual({ plans: 0, rules: 0 });
  });
});
