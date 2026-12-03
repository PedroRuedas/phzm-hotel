/**
 * Política de cancelamento e o plano padrão de cada tipo de quarto. Fica fora de `rates.ts`
 * porque `inventory.ts` cria o plano padrão (e `rates.ts` importa de `inventory.ts`).
 */
import { z } from 'zod';

import { recordAudit } from '@/modules/audit/audit';
import type { TenantTx } from '@/server/db/tenant';

export const CancellationPolicy = z.object({
  kind: z.enum(['FLEXIBLE', 'MODERATE', 'NON_REFUNDABLE']),
  /** Cancelando até N dias antes do check-in, reembolso integral. */
  freeUntilDays: z.number().int().min(0).max(365),
  /** Depois do prazo, percentual reembolsado. */
  refundPctAfter: z.number().int().min(0).max(100),
});
export type CancellationPolicy = z.infer<typeof CancellationPolicy>;

export const CANCELLATION_TEMPLATES = {
  FLEXIBLE: { kind: 'FLEXIBLE', freeUntilDays: 1, refundPctAfter: 0 },
  MODERATE: { kind: 'MODERATE', freeUntilDays: 7, refundPctAfter: 50 },
  NON_REFUNDABLE: { kind: 'NON_REFUNDABLE', freeUntilDays: 0, refundPctAfter: 0 },
} as const satisfies Record<CancellationPolicy['kind'], CancellationPolicy>;

export const DEFAULT_RATE_PLAN_NAME = 'Tarifa padrão';

/** Cria o plano "Tarifa padrão" (Flexível) na transação de quem criou o tipo, com audit. */
export async function createDefaultRatePlan(
  tx: TenantTx,
  args: { tenantId: string; roomTypeId: string; actorUserId: string },
): Promise<{ id: string }> {
  const plan = await tx.ratePlan.create({
    data: {
      tenantId: args.tenantId,
      roomTypeId: args.roomTypeId,
      name: DEFAULT_RATE_PLAN_NAME,
      cancellationPolicy: CANCELLATION_TEMPLATES.FLEXIBLE,
    },
    select: { id: true },
  });
  await recordAudit(tx, {
    actorUserId: args.actorUserId,
    action: 'rate_plan.created',
    entity: 'rate_plan',
    entityId: plan.id,
    metadata: { name: DEFAULT_RATE_PLAN_NAME, roomTypeId: args.roomTypeId },
  });
  return plan;
}
