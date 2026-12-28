import { randomUUID } from 'node:crypto';

import {
  approveSubscriptionPayment,
  creditSubscriptionPeriod,
} from '@/modules/billing/subscription-sync';
import { closeOwner } from '@/server/db/owner';
import { db } from '@/server/db/client';
import { withTenant } from '@/server/db/tenant';
import { runBillingTick } from '@/worker/jobs/billing-tick';

/**
 * Passos de servidor da assinatura para o E2E, fora do processo do Playwright (que não carrega o
 * cliente do Prisma). Rodado pelo spec com `node --import tsx`; imprime JSON na saída padrão.
 * Precisa de DATABASE_URL e DATABASE_URL_OWNER do banco do E2E.
 *
 * - `tick`: roda o job diário `billing.tick`;
 * - `approve <tenantId> <paymentId>`: aprova a cobrança, no lugar do webhook do Mercado Pago;
 * - `card-charge <tenantId>`: uma cobrança aprovada do cartão vigente, no lugar do webhook de
 *   `authorized_payment` (o `FakeMp` do servidor é outro processo e não chega aqui).
 */
async function main(): Promise<unknown> {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'tick') return runBillingTick();
  if (command === 'approve') {
    const [tenantId, paymentId] = args;
    if (!tenantId || !paymentId) throw new Error('Uso: approve <tenantId> <paymentId>');
    const outcome = await withTenant(tenantId, (tx) =>
      approveSubscriptionPayment(tx, tenantId, paymentId, new Date()),
    );
    return { outcome };
  }
  if (command === 'card-charge') {
    const [tenantId] = args;
    if (!tenantId) throw new Error('Uso: card-charge <tenantId>');
    return chargeCard(tenantId);
  }
  throw new Error(`Comando desconhecido: ${command ?? '(nenhum)'}`);
}

/**
 * Como `syncAuthorizedPayment` com a cobrança aprovada: trava o hotel, insere a linha `CARD_MP`
 * `APPROVED` com o plano, o ciclo e o valor do preapproval vigente e credita o período.
 */
async function chargeCard(tenantId: string): Promise<{ periodEnd: string }> {
  return withTenant(tenantId, async (tx) => {
    await tx.$queryRaw`select id from tenant where id = ${tenantId}::uuid for update`;
    const subscription = await tx.subscription.findUnique({
      where: { tenantId },
      select: { cardPreapprovalId: true },
    });
    if (!subscription?.cardPreapprovalId) throw new Error('Hotel sem preapproval vigente.');
    const card = await tx.cardPreapproval.findFirstOrThrow({
      where: { id: subscription.cardPreapprovalId, tenantId },
      select: { cardPlan: true, cardCycle: true, cardAmount: true },
    });
    const now = new Date();
    const id = randomUUID();
    const row = await tx.subscriptionPayment.create({
      data: {
        tenantId,
        plan: card.cardPlan,
        billingCycle: card.cardCycle,
        amount: card.cardAmount,
        method: 'CARD_MP',
        status: 'APPROVED',
        providerPaymentId: `e2e-pay-${id}`,
        providerAuthorizedPaymentId: `e2e-ap-${id}`,
        approvedAt: now,
      },
      select: { id: true, createdAt: true },
    });
    const { periodEnd } = await creditSubscriptionPeriod(
      tx,
      tenantId,
      {
        id: row.id,
        plan: card.cardPlan,
        billingCycle: card.cardCycle,
        amount: card.cardAmount,
        createdAt: row.createdAt,
      },
      now,
    );
    return { periodEnd: periodEnd.toISOString() };
  });
}

main()
  .then(async (result) => {
    process.stdout.write(`${JSON.stringify(result)}\n`);
    await closeOwner();
    await db.$disconnect();
  })
  .catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
