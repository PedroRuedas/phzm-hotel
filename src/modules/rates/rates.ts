/**
 * Planos tarifários, regras de preço e feriados locais (todos exigem `settings.manage`),
 * mais `getPricingContext`, que monta a entrada de `quoteStay` a partir do banco.
 */
import { z } from 'zod';

import { getHotelFloorPlan } from '@/brands/floor-plan-registry';
import { addDays, fromDbDate, parseLocalDate, toDbDate, type LocalDate } from '@/lib/dates';
import { definedOnly } from '@/lib/patch';
import { recordAudit } from '@/modules/audit/audit';
import { DuplicateNameError } from '@/modules/inventory/inventory';
import { NotFoundError } from '@/server/auth/errors';
import { requireMembership } from '@/server/auth/session';
import { withTenant, type TenantTx } from '@/server/db/tenant';

import { brazilianHolidays } from './holidays';
import { CancellationPolicy } from './policy';
import type { PriceRule, PriceRuleKind, QuoteInput } from './quote';

export { CANCELLATION_TEMPLATES, CancellationPolicy, DEFAULT_RATE_PLAN_NAME } from './policy';

const RATE_PLAN_DUPLICATE = 'Já existe um plano com esse nome para este tipo de quarto.';
const HOLIDAY_DUPLICATE = 'Já existe um feriado nessa data.';

const KINDS = [
  'DATE_OVERRIDE',
  'HOLIDAY',
  'SEASON',
  'WEEKEND',
] as const satisfies readonly PriceRuleKind[];
/** Noites de sexta e sábado (0 = domingo). */
const DEFAULT_WEEKEND = [5, 6];

const cents = z.number().int().min(0);

function isLocalDate(s: string): boolean {
  try {
    parseLocalDate(s);
    return true;
  } catch {
    return false;
  }
}

const localDate = z
  .string()
  .refine(isLocalDate, { message: 'Data inválida (use AAAA-MM-DD).' })
  .transform((s) => s as LocalDate);

// Campos SEM default: o patch de update é `.partial()` deles (no Zod 4, um default dentro
// do `.partial()` ainda é aplicado e sobrescreveria o valor gravado).
const ratePlanFields = z.object({
  name: z.string().trim().min(1).max(80),
  discountPct: z.number().int().min(0).max(100),
  cancellationPolicy: CancellationPolicy,
  active: z.boolean(),
  publicVisible: z.boolean(),
});

const ratePlanCreate = ratePlanFields.extend({
  roomTypeId: z.uuid(),
  discountPct: ratePlanFields.shape.discountPct.default(0),
  active: z.boolean().default(true),
  publicVisible: z.boolean().default(true),
});

const ratePlanUpdate = ratePlanFields.partial().extend({ id: z.uuid() });

const priceRuleSchema = z
  .object({
    roomTypeId: z.uuid(),
    kind: z.enum(KINDS),
    name: z.string().trim().min(1).max(80),
    startDate: localDate.nullish(),
    endDate: localDate.nullish(),
    weekdays: z.array(z.number().int().min(0).max(6)).max(7).optional(),
    amount: cents.nullish(),
    pctAdjust: z.number().int().min(-100).max(1000).nullish(),
    minStay: z.number().int().min(1).max(365).nullish(),
  })
  .superRefine((v, ctx) => {
    if ((v.amount == null) === (v.pctAdjust == null)) {
      ctx.addIssue({
        code: 'custom',
        message: 'Informe o valor da diária ou o ajuste percentual (só um dos dois).',
        path: ['amount'],
      });
    }
    if ((v.kind === 'SEASON' || v.kind === 'DATE_OVERRIDE') && (!v.startDate || !v.endDate)) {
      ctx.addIssue({
        code: 'custom',
        message: 'Temporadas e datas específicas exigem data de início e de fim.',
        path: [v.startDate ? 'endDate' : 'startDate'],
      });
    }
    if (v.startDate && v.endDate && v.endDate < v.startDate) {
      ctx.addIssue({
        code: 'custom',
        message: 'A data de fim não pode ser anterior à de início.',
        path: ['endDate'],
      });
    }
    if (v.kind === 'WEEKEND' && v.weekdays !== undefined && v.weekdays.length === 0) {
      ctx.addIssue({
        code: 'custom',
        message: 'Escolha ao menos um dia da semana.',
        path: ['weekdays'],
      });
    }
  })
  .transform((v) => ({
    ...v,
    startDate: v.startDate ?? null,
    endDate: v.endDate ?? null,
    weekdays: [...new Set(v.weekdays ?? (v.kind === 'WEEKEND' ? DEFAULT_WEEKEND : []))].sort(
      (a, b) => a - b,
    ),
    amount: v.amount ?? null,
    pctAdjust: v.pctAdjust ?? null,
    minStay: v.minStay ?? null,
  }));

const holidaySchema = z.object({ date: localDate, name: z.string().trim().min(1).max(80) });

const pricingArgs = z.object({
  tenantId: z.uuid(),
  roomTypeId: z.uuid(),
  ratePlanId: z.uuid(),
  checkIn: localDate,
  checkOut: localDate,
});

export type RatePlanInput = z.input<typeof ratePlanCreate>;
export type RatePlanUpdateInput = z.input<typeof ratePlanUpdate>;
export type PriceRuleInput = z.input<typeof priceRuleSchema>;
export type HolidayInput = z.input<typeof holidaySchema>;
export type PricingContext = Omit<QuoteInput, 'checkIn' | 'checkOut' | 'adults' | 'children'>;

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002';
}

async function mapUnique<T>(message: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (isUniqueViolation(error)) throw new DuplicateNameError(message);
    throw error;
  }
}

/** Sob RLS um tipo de outro hotel é invisível; o filtro explícito por tenant reforça. */
async function assertRoomType(tx: TenantTx, tenantId: string, roomTypeId: string) {
  const type = await tx.roomType.findFirst({
    where: { id: roomTypeId, tenantId },
    select: { id: true },
  });
  if (!type) throw new NotFoundError();
}

// ---------------------------------------------------------------------------
// Planos tarifários
// ---------------------------------------------------------------------------

export async function createRatePlan(
  headers: Headers,
  tenantSlug: string,
  rawInput: RatePlanInput,
): Promise<{ id: string }> {
  const { userId, tenantId } = await requireMembership(headers, tenantSlug, 'settings.manage');
  const input = ratePlanCreate.parse(rawInput);
  return mapUnique(RATE_PLAN_DUPLICATE, () =>
    withTenant(tenantId, async (tx) => {
      await assertRoomType(tx, tenantId, input.roomTypeId);
      const created = await tx.ratePlan.create({
        data: { ...input, tenantId },
        select: { id: true },
      });
      await recordAudit(tx, {
        actorUserId: userId,
        action: 'rate_plan.created',
        entity: 'rate_plan',
        entityId: created.id,
        metadata: { name: input.name, roomTypeId: input.roomTypeId },
      });
      return created;
    }),
  );
}

export async function updateRatePlan(
  headers: Headers,
  tenantSlug: string,
  rawInput: RatePlanUpdateInput,
): Promise<void> {
  const { userId, tenantId } = await requireMembership(headers, tenantSlug, 'settings.manage');
  const { id, ...parsed } = ratePlanUpdate.parse(rawInput);
  const patch = definedOnly(parsed);
  await mapUnique(RATE_PLAN_DUPLICATE, () =>
    withTenant(tenantId, async (tx) => {
      const current = await tx.ratePlan.findFirst({
        where: { id, tenantId },
        select: { id: true },
      });
      if (!current) throw new NotFoundError();
      await tx.ratePlan.update({ where: { id, tenantId }, data: patch });
      await recordAudit(tx, {
        actorUserId: userId,
        action: 'rate_plan.updated',
        entity: 'rate_plan',
        entityId: id,
        metadata: { fields: Object.keys(patch) },
      });
    }),
  );
}

/** Planos de um tipo, do mais antigo ao mais novo. Exige só vínculo ao hotel. */
export async function listRatePlans(headers: Headers, tenantSlug: string, roomTypeId: string) {
  const { tenantId } = await requireMembership(headers, tenantSlug);
  const typeId = z.uuid().parse(roomTypeId);
  const plans = await withTenant(tenantId, (tx) =>
    tx.ratePlan.findMany({
      where: { tenantId, roomTypeId: typeId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    }),
  );
  return plans.map((p) => ({
    ...p,
    cancellationPolicy: CancellationPolicy.parse(p.cancellationPolicy),
  }));
}

// ---------------------------------------------------------------------------
// Regras de preço
// ---------------------------------------------------------------------------

type PriceRuleRow = {
  id: string;
  kind: PriceRuleKind;
  startDate: Date | null;
  endDate: Date | null;
  weekdays: number[];
  amount: number | null;
  pctAdjust: number | null;
  minStay: number | null;
  createdAt: Date;
};

function toPriceRule(r: PriceRuleRow): PriceRule {
  return {
    id: r.id,
    kind: r.kind,
    startDate: r.startDate ? fromDbDate(r.startDate) : null,
    endDate: r.endDate ? fromDbDate(r.endDate) : null,
    weekdays: r.weekdays,
    amount: r.amount,
    pctAdjust: r.pctAdjust,
    minStay: r.minStay,
    createdAt: r.createdAt,
  };
}

/** Desempate determinístico entre regras empatadas: criação e depois id. */
const RULE_ORDER = [{ createdAt: 'asc' as const }, { id: 'asc' as const }];

export async function createPriceRule(
  headers: Headers,
  tenantSlug: string,
  rawInput: PriceRuleInput,
): Promise<{ id: string }> {
  const { userId, tenantId } = await requireMembership(headers, tenantSlug, 'settings.manage');
  const input = priceRuleSchema.parse(rawInput);
  return withTenant(tenantId, async (tx) => {
    await assertRoomType(tx, tenantId, input.roomTypeId);
    const created = await tx.priceRule.create({
      data: {
        ...input,
        tenantId,
        startDate: input.startDate ? toDbDate(input.startDate) : null,
        endDate: input.endDate ? toDbDate(input.endDate) : null,
      },
      select: { id: true },
    });
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'price_rule.created',
      entity: 'price_rule',
      entityId: created.id,
      metadata: { name: input.name, kind: input.kind, roomTypeId: input.roomTypeId },
    });
    return created;
  });
}

export async function deletePriceRule(
  headers: Headers,
  tenantSlug: string,
  ruleId: string,
): Promise<void> {
  const { userId, tenantId } = await requireMembership(headers, tenantSlug, 'settings.manage');
  const id = z.uuid().parse(ruleId);
  await withTenant(tenantId, async (tx) => {
    const rule = await tx.priceRule.findFirst({
      where: { id, tenantId },
      select: { name: true, kind: true, roomTypeId: true },
    });
    if (!rule) throw new NotFoundError();
    await tx.priceRule.delete({ where: { id, tenantId } });
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'price_rule.deleted',
      entity: 'price_rule',
      entityId: id,
      metadata: rule,
    });
  });
}

/** Regras de um tipo, na ordem de criação. Exige só vínculo ao hotel. */
export async function listPriceRules(headers: Headers, tenantSlug: string, roomTypeId: string) {
  const { tenantId } = await requireMembership(headers, tenantSlug);
  const typeId = z.uuid().parse(roomTypeId);
  const rows = await withTenant(tenantId, (tx) =>
    tx.priceRule.findMany({ where: { tenantId, roomTypeId: typeId }, orderBy: RULE_ORDER }),
  );
  return rows.map((r) => ({ ...toPriceRule(r), name: r.name }));
}

// ---------------------------------------------------------------------------
// Feriados locais
// ---------------------------------------------------------------------------

export async function addHoliday(
  headers: Headers,
  tenantSlug: string,
  rawInput: HolidayInput,
): Promise<{ id: string }> {
  const { userId, tenantId } = await requireMembership(headers, tenantSlug, 'settings.manage');
  const input = holidaySchema.parse(rawInput);
  return mapUnique(HOLIDAY_DUPLICATE, () =>
    withTenant(tenantId, async (tx) => {
      const created = await tx.holiday.create({
        data: { tenantId, date: toDbDate(input.date), name: input.name },
        select: { id: true },
      });
      await recordAudit(tx, {
        actorUserId: userId,
        action: 'holiday.added',
        entity: 'holiday',
        entityId: created.id,
        metadata: { date: input.date, name: input.name },
      });
      return created;
    }),
  );
}

export async function removeHoliday(
  headers: Headers,
  tenantSlug: string,
  holidayId: string,
): Promise<void> {
  const { userId, tenantId } = await requireMembership(headers, tenantSlug, 'settings.manage');
  const id = z.uuid().parse(holidayId);
  await withTenant(tenantId, async (tx) => {
    const holiday = await tx.holiday.findFirst({ where: { id, tenantId } });
    if (!holiday) throw new NotFoundError();
    await tx.holiday.delete({ where: { id, tenantId } });
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'holiday.removed',
      entity: 'holiday',
      entityId: id,
      metadata: { date: fromDbDate(holiday.date), name: holiday.name },
    });
  });
}

/** Feriados locais do hotel, por data. Exige só vínculo ao hotel. */
export async function listHolidays(headers: Headers, tenantSlug: string) {
  const { tenantId } = await requireMembership(headers, tenantSlug);
  const rows = await withTenant(tenantId, (tx) =>
    tx.holiday.findMany({ where: { tenantId }, orderBy: { date: 'asc' } }),
  );
  return rows.map((h) => ({ id: h.id, date: fromDbDate(h.date), name: h.name }));
}

// ---------------------------------------------------------------------------
// Contexto de preço para quoteStay
// ---------------------------------------------------------------------------

/**
 * Carrega, na transação dada (já sob `withTenant`), tudo o que `quoteStay` precisa além
 * da estadia em si. Feriados (locais e nacionais) cobrem [checkIn, checkOut + 1 dia):
 * a noite que começa em d é de feriado se d ou d+1 for feriado, então o dia do checkout
 * conta como véspera da última noite. Plano de outro tipo ou de outro hotel → NotFoundError.
 */
export async function getPricingContext(
  tx: TenantTx,
  rawArgs: {
    tenantId: string;
    roomTypeId: string;
    ratePlanId: string;
    checkIn: LocalDate;
    checkOut: LocalDate;
  },
): Promise<PricingContext> {
  const { tenantId, roomTypeId, ratePlanId, checkIn, checkOut } = pricingArgs.parse(rawArgs);
  const holidayEnd = addDays(checkOut, 1);

  const type = await tx.roomType.findFirst({
    where: { id: roomTypeId, tenantId },
    select: {
      name: true,
      tenant: { select: { slug: true } },
      basePrice: true,
      baseOccupancy: true,
      maxOccupancy: true,
      extraAdultPrice: true,
      extraChildPrice: true,
    },
  });
  if (!type) throw new NotFoundError();
  const { name, tenant, ...roomType } = type;
  const prices = getHotelFloorPlan(tenant.slug)?.categories.find(
    (category) => category.name === name,
  )?.prices;
  // Aplica a terceira faixa da planta enquanto o tipo usa a tarifa-base cadastrada no seed.
  const thirdAdultSurcharge =
    prices &&
    prices[0] !== null &&
    prices[1] !== null &&
    prices[2] !== null &&
    roomType.baseOccupancy === 1 &&
    roomType.basePrice === prices[0] &&
    roomType.extraAdultPrice === prices[1] - prices[0]
      ? prices[2] - prices[1] - roomType.extraAdultPrice
      : 0;

  const ratePlan = await tx.ratePlan.findFirst({
    where: { id: ratePlanId, tenantId, roomTypeId },
    select: { id: true, discountPct: true },
  });
  if (!ratePlan) throw new NotFoundError();

  // Só as regras cuja janela (se houver) toca alguma noite de [checkIn, checkOut).
  const rules = await tx.priceRule.findMany({
    where: {
      tenantId,
      roomTypeId,
      AND: [
        { OR: [{ startDate: null }, { startDate: { lt: toDbDate(checkOut) } }] },
        { OR: [{ endDate: null }, { endDate: { gte: toDbDate(checkIn) } }] },
      ],
    },
    orderBy: RULE_ORDER,
  });

  const local = await tx.holiday.findMany({
    where: { tenantId, date: { gte: toDbDate(checkIn), lt: toDbDate(holidayEnd) } },
    select: { date: true },
  });

  const dates = new Set<LocalDate>(local.map((h) => fromDbDate(h.date)));
  const firstYear = Number(checkIn.slice(0, 4));
  const lastYear = Number(holidayEnd.slice(0, 4));
  for (let year = firstYear; year <= lastYear; year++) {
    for (const h of brazilianHolidays(year)) {
      if (h.date >= checkIn && h.date < holidayEnd) dates.add(h.date);
    }
  }

  return {
    roomType: thirdAdultSurcharge ? { ...roomType, thirdAdultSurcharge } : roomType,
    ratePlan,
    rules: rules.map(toPriceRule),
    holidays: [...dates].sort(),
  };
}
