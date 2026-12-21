/**
 * Prévia de tarifas: o preço de cada noite de um mês, para o dono ver o efeito das regras
 * antes de sair da tela. Um único contexto de preço para o mês inteiro (consultas
 * constantes) e uma cotação pura da "estadia" [dia 1, dia 1 do mês seguinte): cada noite
 * da cotação é exatamente o preço daquela noite avulsa, porque `quoteStay` precifica noite
 * a noite e o mínimo de estadia não altera valores.
 */
import { z } from 'zod';

import { parseLocalDate, todayIn, type LocalDate } from '@/lib/dates';
import { NotFoundError } from '@/server/auth/errors';
import { requireMembership } from '@/server/auth/session';
import { withTenant } from '@/server/db/tenant';

import { quoteStay } from './quote';
import { getPricingContext } from './rates';

/** 'YYYY-MM', ano 2000-2199. */
export const previewMonth = z.string().regex(/^(20|21)\d{2}-(0[1-9]|1[0-2])$/);

const previewInput = z.object({
  roomTypeId: z.uuid(),
  ratePlanId: z.uuid().optional(),
  month: previewMonth.optional(),
});

/** Ocupação mostrada na prévia (limitada ao máximo do tipo). */
const PREVIEW_ADULTS = 2;

export interface RatePreviewNight {
  date: LocalDate;
  /** Centavos, já com extras e desconto do plano. */
  total: number;
  ruleName: string | null;
}

export interface RatePreview {
  month: string;
  today: LocalDate;
  adults: number;
  ratePlan: { id: string; name: string };
  nights: RatePreviewNight[];
}

function monthBounds(month: string): { first: LocalDate; next: LocalDate } {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const nextY = m === 12 ? y + 1 : y;
  const nextM = m === 12 ? 1 : m + 1;
  return {
    first: parseLocalDate(`${month}-01`),
    next: parseLocalDate(`${nextY}-${String(nextM).padStart(2, '0')}-01`),
  };
}

export async function getRatePreview(
  headers: Headers,
  tenantSlug: string,
  rawInput: z.input<typeof previewInput>,
): Promise<RatePreview> {
  // Leitura: o painel suspenso fica só para consulta (D4).
  const { tenantId } = await requireMembership(headers, tenantSlug, 'settings.manage', {
    allowWhenSuspended: true,
  });
  const input = previewInput.parse(rawInput);

  return withTenant(tenantId, async (tx) => {
    const tenant = await tx.tenant.findFirst({
      where: { id: tenantId },
      select: { timezone: true },
    });
    if (!tenant) throw new NotFoundError();
    const today = todayIn(tenant.timezone, new Date());
    const month = input.month ?? today.slice(0, 7);

    // Plano pedido ou o mais antigo do tipo (a "Tarifa padrão" criada junto com ele).
    const ratePlan = await tx.ratePlan.findFirst({
      where: {
        tenantId,
        roomTypeId: input.roomTypeId,
        ...(input.ratePlanId ? { id: input.ratePlanId } : {}),
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true, name: true },
    });
    if (!ratePlan) throw new NotFoundError();

    const { first, next } = monthBounds(month);
    const context = await getPricingContext(tx, {
      tenantId,
      roomTypeId: input.roomTypeId,
      ratePlanId: ratePlan.id,
      checkIn: first,
      checkOut: next,
    });
    const adults = Math.min(PREVIEW_ADULTS, context.roomType.maxOccupancy);
    const quote = quoteStay({ ...context, checkIn: first, checkOut: next, adults, children: 0 });

    const ruleNames = new Map(
      (
        await tx.priceRule.findMany({
          where: { tenantId, id: { in: context.rules.map((r) => r.id) } },
          select: { id: true, name: true },
        })
      ).map((r) => [r.id, r.name]),
    );

    return {
      month,
      today,
      adults,
      ratePlan,
      nights: quote.nights.map((n) => ({
        date: n.date,
        total: n.total,
        ruleName: n.ruleId ? (ruleNames.get(n.ruleId) ?? null) : null,
      })),
    };
  });
}
