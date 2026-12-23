import type { TenantStatus } from '@/generated/prisma/enums';
import { recordAudit } from '@/modules/audit/audit';
import { subscriptionState } from '@/modules/billing/state';
import { SUBSCRIPTION_SWEEP_WINDOW_MS } from '@/modules/billing/subscription-sync';
import { ownerQuery, type OwnerQuery } from '@/server/db/owner';
import { withTenant } from '@/server/db/tenant';

export type BillingTickResult = { changed: number; expired: number };

type TenantRow = {
  tenant_id: string;
  status: TenantStatus;
  timezone: string;
  trial_ends_at: Date;
  current_period_end: Date | null;
};

/**
 * Job horário da assinatura (`billing.tick`, minuto 15). Recalcula o status de cada hotel a partir
 * das datas (D8), no fuso dele, e grava só quando muda, auditando `subscription.status_changed`
 * com `{ from, to }`. Expira as cobranças `PENDING` vencidas há mais de 24 h (a janela da varredura). Rodar de novo no mesmo dia não
 * muda nada.
 *
 * A conexão owner só lista hotéis e cobranças; cada escrita roda em `withTenant`, que relê as
 * datas com o hotel travado (um pagamento aprovado no meio do caminho vence). Um hotel com erro
 * não para os outros; no fim o job falha para o pg-boss registrar.
 */
export async function runBillingTick(
  deps: { now?: () => Date } = {},
  ownerDb: OwnerQuery = ownerQuery(),
): Promise<BillingTickResult> {
  const now = (deps.now ?? (() => new Date()))();
  let failed = 0;

  const { rows: tenants } = await ownerDb.query<TenantRow>(
    `select t.id::text as tenant_id, t.status::text as status, t.timezone, t.trial_ends_at,
            s.current_period_end
       from tenant t left join subscription s on s.tenant_id = t.id
      order by t.id`,
  );
  let changed = 0;
  for (const row of tenants) {
    const next = subscriptionState(
      now,
      { trialEndsAt: new Date(row.trial_ends_at), currentPeriodEnd: dateOrNull(row) },
      row.timezone,
    );
    if (next === row.status) continue;
    try {
      if (await applyStatus(row.tenant_id, now)) changed += 1;
    } catch (error) {
      failed += 1;
      logFailure('billing.tick_status_failed', row.tenant_id, error);
    }
  }

  // Só depois da janela da varredura (24 h após o vencimento): até lá a varredura ainda reconsulta
  // o MP e aprova um Pix pago cujo webhook se perdeu. Expirar antes tiraria a cobrança dela.
  const expireBefore = new Date(now.getTime() - SUBSCRIPTION_SWEEP_WINDOW_MS);
  const { rows: pending } = await ownerDb.query<{ tenant_id: string; id: string }>(
    `select tenant_id::text as tenant_id, id::text as id from subscription_payment
      where status = 'PENDING' and expires_at < $1
      order by expires_at, id`,
    [expireBefore],
  );
  let expired = 0;
  for (const row of pending) {
    try {
      if (await expirePayment(row.tenant_id, row.id, expireBefore)) expired += 1;
    } catch (error) {
      failed += 1;
      logFailure('billing.tick_expire_failed', row.tenant_id, error);
    }
  }

  if (failed > 0) throw new Error(`billing.tick: ${failed} item(ns) com erro`);
  return { changed, expired };
}

function dateOrNull(row: TenantRow): Date | null {
  return row.current_period_end ? new Date(row.current_period_end) : null;
}

/** Recalcula com as datas relidas sob trava e grava se mudou. `true` quando gravou. */
async function applyStatus(tenantId: string, now: Date): Promise<boolean> {
  return withTenant(tenantId, async (tx) => {
    await tx.$queryRaw`select id from tenant where id = ${tenantId}::uuid for update`;
    const tenant = await tx.tenant.findUnique({
      where: { id: tenantId },
      select: { status: true, timezone: true, trialEndsAt: true },
    });
    if (!tenant) return false;
    const subscription = await tx.subscription.findUnique({
      where: { tenantId },
      select: { currentPeriodEnd: true },
    });
    const to = subscriptionState(
      now,
      { trialEndsAt: tenant.trialEndsAt, currentPeriodEnd: subscription?.currentPeriodEnd ?? null },
      tenant.timezone,
    );
    if (to === tenant.status) return false;
    await tx.tenant.update({ where: { id: tenantId }, data: { status: to } });
    await recordAudit(tx, {
      actorUserId: null,
      action: 'subscription.status_changed',
      entity: 'tenant',
      entityId: tenantId,
      metadata: { from: tenant.status, to },
    });
    return true;
  });
}

/**
 * `PENDING` vencida antes de `expireBefore` → `EXPIRED`. Um webhook tardio ainda aprova
 * (`subscription-sync.ts`).
 */
async function expirePayment(
  tenantId: string,
  paymentId: string,
  expireBefore: Date,
): Promise<boolean> {
  return withTenant(tenantId, async (tx) => {
    const { count } = await tx.subscriptionPayment.updateMany({
      where: { id: paymentId, tenantId, status: 'PENDING', expiresAt: { lt: expireBefore } },
      data: { status: 'EXPIRED' },
    });
    if (count === 0) return false;
    await recordAudit(tx, {
      actorUserId: null,
      action: 'subscription.pix_expired',
      entity: 'subscription_payment',
      entityId: paymentId,
      metadata: { source: 'billing.tick' },
    });
    return true;
  });
}

function logFailure(event: string, tenantId: string, error: unknown): void {
  console.error(
    JSON.stringify({ event, tenantId, error: error instanceof Error ? error.name : 'UNKNOWN' }),
  );
}
