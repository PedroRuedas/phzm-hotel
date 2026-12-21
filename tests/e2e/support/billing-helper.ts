import { approveSubscriptionPayment } from '@/modules/billing/subscription-sync';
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
 * - `approve <tenantId> <paymentId>`: aprova a cobrança, no lugar do webhook do Mercado Pago.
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
  throw new Error(`Comando desconhecido: ${command ?? '(nenhum)'}`);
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
