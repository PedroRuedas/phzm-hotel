import type { TenantStatus } from '@/generated/prisma/enums';
import { recordAudit } from '@/modules/audit/audit';
import {
  dueKey,
  dueSoonThreshold,
  enqueueBillingNotification,
  termsKey,
  type DueSoonDays,
} from '@/modules/billing/notifications';
import { paidUntilFrom, subscriptionState } from '@/modules/billing/state';
import { recordStatusChange } from '@/modules/billing/status-change';
import {
  termsVersionIndex,
  upcomingTermsVersion,
  type TermsVersion,
} from '@/modules/billing/terms';
import { SUBSCRIPTION_SWEEP_WINDOW_MS } from '@/modules/billing/subscription-sync';
import { ownerQuery, type OwnerQuery } from '@/server/db/owner';
import { withTenant } from '@/server/db/tenant';

export type BillingTickResult = {
  changed: number;
  expired: number;
  dueSoon: number;
  termsNotices: number;
};

/** Limiares de "vence em breve", do maior para o menor. */
const DUE_SOON_DAYS: readonly DueSoonDays[] = [7, 3, 1];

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
 * com `{ from, to }` (`recordStatusChange`, que grava o e-mail de atraso na outbox). Expira as
 * cobranças `PENDING` vencidas há mais de 24 h (a janela da varredura) e grava o `DUE_SOON` dos
 * hotéis perto do vencimento. Durante o aviso prévio de uma versão nova dos termos, grava o
 * `TERMS_UPDATED` de cada hotel não suspenso (chave `terms:{versão}`: um e-mail só). Rodar de
 * novo no mesmo dia não muda nada.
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

  // "Vence em breve" (spec §5.5): todos os hotéis não suspensos com vencimento, não só os que
  // mudaram de status. Hotel com cartão AUTHORIZED não recebe (o cartão cobra sozinho).
  const { rows: dueRows } = await ownerDb.query<TenantRow>(
    `select t.id::text as tenant_id, t.status::text as status, t.timezone, t.trial_ends_at,
            s.current_period_end
       from tenant t
       left join subscription s on s.tenant_id = t.id
       left join card_preapproval cp on cp.id = s.card_preapproval_id
      where t.status <> 'SUSPENDED' and cp.status is distinct from 'AUTHORIZED'
      order by t.id`,
  );
  let dueSoon = 0;
  for (const row of dueRows) {
    const paidUntil = paidUntilFrom({
      trialEndsAt: new Date(row.trial_ends_at),
      currentPeriodEnd: dateOrNull(row),
    });
    if (dueSoonThreshold(paidUntil, now, row.timezone) === null) continue;
    try {
      if (await enqueueDueSoon(row.tenant_id, now)) dueSoon += 1;
    } catch (error) {
      failed += 1;
      logFailure('billing.tick_due_soon_failed', row.tenant_id, error);
    }
  }

  // Aviso dos termos (spec §5.8): publicar a versão em TERMS_VERSIONS basta. A chave garante um
  // envio só por hotel e versão; quem se cadastra no aviso já aceitou as duas e não recebe.
  let termsNotices = 0;
  const upcoming = upcomingTermsVersion(now);
  if (upcoming) {
    const { rows: termsRows } = await ownerDb.query<{ tenant_id: string }>(
      `select t.id::text as tenant_id from tenant t where t.status <> 'SUSPENDED' order by t.id`,
    );
    for (const row of termsRows) {
      try {
        if (await enqueueTermsNotice(row.tenant_id, upcoming)) termsNotices += 1;
      } catch (error) {
        failed += 1;
        logFailure('billing.tick_terms_failed', row.tenant_id, error);
      }
    }
  }

  if (failed > 0) throw new Error(`billing.tick: ${failed} item(ns) com erro`);
  return { changed, expired, dueSoon, termsNotices };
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
    await recordStatusChange(tx, tenantId, {
      from: tenant.status,
      to,
      paidUntil: paidUntilFrom({
        trialEndsAt: tenant.trialEndsAt,
        currentPeriodEnd: subscription?.currentPeriodEnd ?? null,
      }),
      actorUserId: null,
    });
    return true;
  });
}

/**
 * Grava o `DUE_SOON` do menor limiar que vale hoje, com as datas relidas no hotel. Já existe a
 * chave de um limiar menor ou igual para o mesmo vencimento → nada. Senão os limiares maiores
 * entram `SKIPPED` (um e-mail só, mesmo na primeira avaliação com 1 dia) e o atual `PENDING`.
 * `true` quando gravou o `PENDING`.
 */
async function enqueueDueSoon(tenantId: string, now: Date): Promise<boolean> {
  return withTenant(tenantId, async (tx) => {
    const tenant = await tx.tenant.findUnique({
      where: { id: tenantId },
      select: { status: true, timezone: true, trialEndsAt: true },
    });
    if (!tenant || tenant.status === 'SUSPENDED') return false;
    const subscription = await tx.subscription.findUnique({
      where: { tenantId },
      select: { currentPeriodEnd: true, cardPreapproval: { select: { status: true } } },
    });
    if (subscription?.cardPreapproval?.status === 'AUTHORIZED') return false;
    const paidUntil = paidUntilFrom({
      trialEndsAt: tenant.trialEndsAt,
      currentPeriodEnd: subscription?.currentPeriodEnd ?? null,
    });
    const days = dueSoonThreshold(paidUntil, now, tenant.timezone);
    if (days === null) return false;

    const covered = DUE_SOON_DAYS.filter((d) => d <= days).map((d) => dueKey(paidUntil, d));
    const existing = await tx.billingNotification.findFirst({
      where: { tenantId, dedupeKey: { in: covered } },
      select: { id: true },
    });
    if (existing) return false;

    const data = { paidUntil: paidUntil.toISOString() };
    for (const larger of DUE_SOON_DAYS.filter((d) => d > days)) {
      await enqueueBillingNotification(
        tx,
        tenantId,
        'DUE_SOON',
        dueKey(paidUntil, larger),
        { ...data, days: larger },
        { status: 'SKIPPED' },
      );
    }
    return enqueueBillingNotification(tx, tenantId, 'DUE_SOON', dueKey(paidUntil, days), {
      ...data,
      days,
    });
  });
}

/**
 * Grava o `TERMS_UPDATED` da versão anunciada, relendo o hotel. Suspenso → nada. O hotel que já
 * aceitou essa versão (cadastro durante o aviso, ou "Aceitar agora") também não recebe: o e-mail
 * pede um aceite que ele já deu. `true` quando gravou.
 */
async function enqueueTermsNotice(tenantId: string, upcoming: TermsVersion): Promise<boolean> {
  return withTenant(tenantId, async (tx) => {
    const tenant = await tx.tenant.findUnique({
      where: { id: tenantId },
      select: { status: true },
    });
    if (!tenant || tenant.status === 'SUSPENDED') return false;
    const subscription = await tx.subscription.findUnique({
      where: { tenantId },
      select: { termsVersion: true },
    });
    if (
      termsVersionIndex(subscription?.termsVersion ?? null) >= termsVersionIndex(upcoming.version)
    ) {
      return false;
    }
    return enqueueBillingNotification(tx, tenantId, 'TERMS_UPDATED', termsKey(upcoming.version), {
      version: upcoming.version,
      effectiveAt: upcoming.effectiveAt.toISOString(),
    });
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
