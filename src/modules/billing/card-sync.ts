/**
 * Sincronização do cartão recorrente (Fase 6B, spec §5.1 "Sincronizar"): estado do preapproval,
 * crédito das cobranças aprovadas e estorno/contestação. Sem sessão: só o webhook da plataforma,
 * a varredura do worker e as actions (que autenticam) chamam. Sempre o token da plataforma.
 *
 * Como `syncSubscriptionPayment`: o MP é consultado FORA de transação e o resultado é gravado numa
 * transação curta. `NOT_FOUND` do MP → `'IGNORED'`, sem mudar estado nem enfileirar e-mail.
 * Nenhum dado do cartão nem e-mail passa por aqui; alertas só com ids.
 */
import { randomUUID } from 'node:crypto';

import type { BillingCycle, CardSubscriptionStatus, PlanKey } from '@/generated/prisma/enums';
import { recordAudit } from '@/modules/audit/audit';
import {
  MpError,
  type AuthorizedPayment,
  type MpPayment,
  type MpPreapprovalStatus,
  type Preapproval,
} from '@/modules/payments/mp/client';
import { withTenant, type TenantTx } from '@/server/db/tenant';

import { cardFrequency, pendingBaseChanged } from './card-rules';
import { cardCancelledKey, cardFailedKey, enqueueBillingNotification } from './notifications';
import { getPlatformMp, type PlatformMp } from './platform-mp';
import { chargeAmount, PLANS } from './plans';
import { paidUntilFrom, subscriptionState } from './state';
import { recordStatusChange } from './status-change';
import {
  cancelPending,
  cardPeriodEnd,
  creditSubscriptionPeriod,
  type SubscriptionSyncDeps,
} from './subscription-sync';

export type CardSyncOutcome = 'CHANGED' | 'UNCHANGED' | 'IGNORED';
export type AuthorizedPaymentOutcome = 'APPROVED' | 'ALREADY' | 'FAILED' | 'NOOP' | 'IGNORED';
export type ReversalOutcome = 'REVERSED' | 'RESOLVED' | 'NOOP' | 'IGNORED';

const STATUS_MAP: Record<MpPreapprovalStatus, CardSubscriptionStatus> = {
  pending: 'PENDING',
  authorized: 'AUTHORIZED',
  paused: 'PAUSED',
  cancelled: 'CANCELLED',
};

export function mapPreapprovalStatus(s: MpPreapprovalStatus): CardSubscriptionStatus {
  return STATUS_MAP[s];
}

const REVERSAL_STATUSES = new Set<MpPayment['status']>([
  'refunded',
  'charged_back',
  'in_mediation',
]);

function resolvePlatform(deps: SubscriptionSyncDeps): PlatformMp | null {
  return deps.platform === undefined ? getPlatformMp() : deps.platform;
}

function mpCode(error: unknown): string {
  return error instanceof MpError ? error.code : 'UNEXPECTED';
}

/** Chamada ao MP que devolve `null` em `NOT_FOUND` e relança o resto (quem chama tenta de novo). */
async function orNotFound<T>(call: () => Promise<T>): Promise<T | null> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof MpError && error.code === 'NOT_FOUND') return null;
    throw error;
  }
}

/** Alerta no padrão atual: `metadata.alert` + `console.error` só com ids. */
async function alert(
  tx: TenantTx,
  tenantId: string,
  action: string,
  entity: 'card_preapproval' | 'subscription_payment',
  entityId: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  console.error(JSON.stringify({ event: action, tenantId, entity, entityId }));
  await recordAudit(tx, {
    actorUserId: null,
    action,
    entity,
    entityId,
    metadata: { alert: true, ...metadata },
  });
}

/** Um alerta por linha e chave: a varredura passa a cada 30 min e não pode repetir o mesmo. */
async function alertOnce(
  tx: TenantTx,
  tenantId: string,
  action: string,
  entity: 'card_preapproval' | 'subscription_payment',
  entityId: string,
  key: { path: string; value: string | number },
  metadata: Record<string, unknown>,
): Promise<void> {
  const seen = await tx.auditLog.findFirst({
    where: { action, entityId, metadata: { path: [key.path], equals: key.value } },
    select: { id: true },
  });
  if (!seen) await alert(tx, tenantId, action, entity, entityId, metadata);
}

/**
 * O plano do ciclo que cobra `amount` com o desconto de fundador atual, ou `null`. Os valores são
 * distintos por plano dentro de um ciclo, então há no máximo um.
 */
function planForAmount(cycle: BillingCycle, founder: boolean, amount: number): PlanKey | null {
  const keys = Object.keys(PLANS) as PlanKey[];
  return keys.find((p) => chargeAmount(p, cycle, founder) === amount) ?? null;
}

/**
 * O plano de uma cobrança aprovada: o `card_plan` quando o valor é o `card_amount`; senão o plano
 * do ciclo que cobra esse valor, com o desconto de fundador atual ou o de antes; `card_plan` se
 * nenhum bate (o alerta `card_amount_mismatch` sai de qualquer jeito).
 */
function creditedPlan(
  row: { cardPlan: PlanKey; cardCycle: BillingCycle; cardAmount: number },
  founder: boolean,
  amount: number,
): PlanKey {
  if (amount === row.cardAmount) return row.cardPlan;
  return (
    planForAmount(row.cardCycle, founder, amount) ??
    planForAmount(row.cardCycle, !founder, amount) ??
    row.cardPlan
  );
}

async function lockTenant(tx: TenantTx, tenantId: string): Promise<void> {
  await tx.$queryRaw`select id from tenant where id = ${tenantId}::uuid for update`;
}

// ---------------------------------------------------------------------------
// Preapproval
// ---------------------------------------------------------------------------

/**
 * Reconsulta o preapproval e grava o status se mudou (`card_status_changed {from, to}`). Ao
 * autorizar ou cancelar apaga o `init_point`. Um cartão AUTHORIZED ou PAUSED cancelado no MP sem
 * ação nossa → `card_cancelled {by: 'provider'}` e `CARD_CANCELLED`. Valor do MP ≠ `card_amount`:
 * o `card_amount_pending` igual confirma plano e valor juntos (`card_amount_changed {by: 'sync'}`);
 * senão alerta `card_amount_drift`. Fora do pendente, nunca troca o plano. Grava o
 * `next_payment_date` do MP em `next_payment_at` (não conta como mudança): o crédito e o painel
 * usam (spec §5.1). Cartão `AUTHORIZED`: se o dado do MP, plausível para a última cobrança
 * aprovada, dá um fim maior que o creditado, estende o fim (`extendCardPeriod`, conta como mudança).
 */
export async function syncCardSubscription(
  tenantId: string,
  preapprovalId: string,
  deps: SubscriptionSyncDeps = {},
): Promise<CardSyncOutcome> {
  const platform = resolvePlatform(deps);
  if (!platform) return 'IGNORED';
  const clock = deps.now ?? (() => new Date());

  const local = await withTenant(tenantId, (tx) =>
    tx.cardPreapproval.findFirst({
      where: { tenantId, preapprovalId },
      select: { id: true, status: true },
    }),
  );
  if (!local) return 'IGNORED';

  // HTTP fora de transação.
  const remote: Preapproval | null = await orNotFound(() =>
    platform.client.getPreapproval(platform.accessToken, preapprovalId),
  );
  if (!remote) return 'IGNORED';

  if (remote.externalReference !== `sub:${tenantId}`) {
    // Um alerta por linha e status do MP: a varredura repete a cada 30 min.
    await withTenant(tenantId, (tx) =>
      alertOnce(
        tx,
        tenantId,
        'subscription.card_foreign_preapproval',
        'card_preapproval',
        local.id,
        { path: 'providerStatus', value: remote.status },
        { providerStatus: remote.status },
      ),
    );
    return 'IGNORED';
  }

  const to = mapPreapprovalStatus(remote.status);
  if (local.status === 'CANCELLED' && to !== 'CANCELLED') {
    // Cancelado aqui e o cancelamento no MP falhou: insiste no MP, nunca reabre a linha. Uma
    // cobrança que passar mesmo assim é creditada com `card_late_payment`.
    try {
      await platform.client.updatePreapproval(platform.accessToken, preapprovalId, {
        status: 'cancelled',
      });
    } catch (error) {
      console.error(
        JSON.stringify({ event: 'subscription.card_cancel_failed', tenantId, code: mpCode(error) }),
      );
    }
    return 'UNCHANGED';
  }

  return withTenant(tenantId, async (tx): Promise<CardSyncOutcome> => {
    await lockTenant(tx, tenantId);
    const row = await tx.cardPreapproval.findFirst({
      where: { id: local.id, tenantId },
      select: {
        id: true,
        status: true,
        cardPlan: true,
        cardCycle: true,
        cardAmount: true,
        cardAmountPending: true,
        authorizedAt: true,
        startDate: true,
        createdAt: true,
        nextPaymentAt: true,
      },
    });
    if (!row) return 'IGNORED';
    if (row.status === 'CANCELLED' && to !== 'CANCELLED') return 'UNCHANGED';
    const now = clock();
    let changed = false;

    if ((row.nextPaymentAt?.getTime() ?? null) !== (remote.nextPaymentDate?.getTime() ?? null)) {
      await tx.cardPreapproval.update({
        where: { id: row.id },
        data: { nextPaymentAt: remote.nextPaymentDate },
      });
    }

    if (to !== row.status) {
      await tx.cardPreapproval.update({
        where: { id: row.id },
        data: {
          status: to,
          ...(to === 'AUTHORIZED' || to === 'CANCELLED' ? { initPoint: null } : {}),
          ...(to === 'AUTHORIZED' && !row.authorizedAt ? { authorizedAt: now } : {}),
          ...(to === 'CANCELLED' ? { cancelledAt: now } : {}),
        },
      });
      await recordAudit(tx, {
        actorUserId: null,
        action: 'subscription.card_status_changed',
        entity: 'card_preapproval',
        entityId: row.id,
        metadata: { from: row.status, to },
      });
      if (row.status === 'PENDING' && to === 'AUTHORIZED') {
        await flagStaleStart(tx, tenantId, row);
      }
      if (to === 'CANCELLED' && (row.status === 'AUTHORIZED' || row.status === 'PAUSED')) {
        // A linha não estava CANCELLED: o cancelamento não foi nosso. Um PENDING que o MP encerrou
        // nunca cobrou: só a mudança de status, sem e-mail de "cobrança cancelada".
        await recordAudit(tx, {
          actorUserId: null,
          action: 'subscription.card_cancelled',
          entity: 'card_preapproval',
          entityId: row.id,
          metadata: { by: 'provider' },
        });
        await enqueueBillingNotification(
          tx,
          tenantId,
          'CARD_CANCELLED',
          cardCancelledKey(preapprovalId),
          {},
        );
      }
      changed = true;
    }

    if (remote.amountCents !== row.cardAmount) {
      // A troca de plano (ou do desconto de fundador) chegou ao MP e caiu antes de gravar: o valor
      // do MP é o pendente. Plano e valor mudam juntos, como no passo 3 do `changeCardPlan`.
      const confirmedPlan =
        row.cardAmountPending === remote.amountCents
          ? await pendingPlan(tx, tenantId, row.cardPlan, row.cardCycle, remote.amountCents)
          : null;
      if (confirmedPlan) {
        await tx.cardPreapproval.update({
          where: { id: row.id },
          data: {
            cardPlan: confirmedPlan,
            cardAmount: remote.amountCents,
            cardAmountPending: null,
          },
        });
        await recordAudit(tx, {
          actorUserId: null,
          action: 'subscription.card_amount_changed',
          entity: 'card_preapproval',
          entityId: row.id,
          metadata: {
            from: row.cardAmount,
            to: remote.amountCents,
            plan: confirmedPlan,
            by: 'sync',
          },
        });
        changed = true;
      } else {
        // Sem pendente, ou um pendente que nenhum plano do ciclo explica: nunca troca sozinho.
        await alertOnce(
          tx,
          tenantId,
          'subscription.card_amount_drift',
          'card_preapproval',
          row.id,
          { path: 'received', value: remote.amountCents },
          {
            expected: row.cardAmount,
            received: remote.amountCents,
            pending: row.cardAmountPending,
          },
        );
      }
    }

    // O `next_payment_date` que o MP só atualizou depois do crédito da cobrança estende o fim.
    if (to === 'AUTHORIZED' && remote.nextPaymentDate) {
      if (await extendCardPeriod(tx, tenantId, row, remote.nextPaymentDate, now)) changed = true;
    }
    return changed ? 'CHANGED' : 'UNCHANGED';
  });
}

/**
 * O MP pode atualizar o `next_payment_date` só minutos depois de cobrar 🟡: no crédito ele ainda
 * devolve o valor velho (o dia da própria cobrança, ou o `start_date` já passado), que
 * `cardMpNextPlausible` descarta, e o fim fica no dia da cobrança seguinte (preapproval reancorado
 * na autorização). Quando um sync (webhook do preapproval, varredura de 30 min, painel) lê o valor
 * novo, o fim da última cobrança `CARD_MP` aprovada é recalculado com ele: `cardPeriodEnd` com a
 * mesma base (`period_start`), aprovação (`approved_at`) e âncora (`start_date`) do crédito, como se
 * o MP tivesse respondido a tempo. Só aumenta, e com o teto do crédito: o fim nunca passa do que
 * `cardPeriodEnd` daria com esse dado (presente máximo de `CARD_LEAD_DAYS` +
 * `CARD_MP_NEXT_MAX_EXTRA_DAYS` = 10 dias, spec §5.1). Só quando o preapproval é o vigente, a
 * cobrança não foi estornada e é o último crédito (o vencimento atual é o fim dela: um Pix ou uma
 * confirmação manual depois já levou o vencimento além). Grava o fim na cobrança e na assinatura,
 * recalcula o status (um hotel que ficou em atraso no dia da cobrança volta a `ACTIVE`) e audita
 * `subscription.card_period_extended`. Idempotente: o mesmo dado não estende de novo.
 */
async function extendCardPeriod(
  tx: TenantTx,
  tenantId: string,
  row: { id: string; startDate: Date; createdAt: Date },
  nextPaymentAt: Date,
  now: Date,
): Promise<boolean> {
  const subscription = await tx.subscription.findUnique({
    where: { tenantId },
    select: { currentPeriodEnd: true, cardPreapprovalId: true },
  });
  if (!subscription?.currentPeriodEnd || subscription.cardPreapprovalId !== row.id) return false;
  const last = await tx.subscriptionPayment.findFirst({
    where: { tenantId, method: 'CARD_MP', status: 'APPROVED', approvedAt: { gte: row.createdAt } },
    orderBy: [{ approvedAt: 'desc' }, { createdAt: 'desc' }],
    select: {
      id: true,
      periodStart: true,
      periodEnd: true,
      approvedAt: true,
      billingCycle: true,
      reversedAt: true,
    },
  });
  if (!last?.periodStart || !last.periodEnd || !last.approvedAt || last.reversedAt) return false;
  const from = subscription.currentPeriodEnd;
  if (last.periodEnd.getTime() !== from.getTime()) return false;

  const tenant = await tx.tenant.findUniqueOrThrow({
    where: { id: tenantId },
    select: { status: true, trialEndsAt: true, timezone: true },
  });
  const to = cardPeriodEnd({
    base: last.periodStart,
    approvedAt: last.approvedAt,
    anchor: row.startDate,
    mpNext: nextPaymentAt,
    timeZone: tenant.timezone,
    cycleMonths: cardFrequency(last.billingCycle),
  });
  if (to.getTime() <= from.getTime()) return false;

  await tx.subscriptionPayment.updateMany({
    where: { id: last.id, tenantId },
    data: { periodEnd: to },
  });
  await tx.subscription.update({ where: { tenantId }, data: { currentPeriodEnd: to } });
  const status = subscriptionState(
    now,
    { trialEndsAt: tenant.trialEndsAt, currentPeriodEnd: to },
    tenant.timezone,
  );
  await tx.tenant.updateMany({ where: { id: tenantId }, data: { status } });
  await recordAudit(tx, {
    actorUserId: null,
    action: 'subscription.card_period_extended',
    entity: 'subscription_payment',
    entityId: last.id,
    metadata: {
      from: from.toISOString(),
      to: to.toISOString(),
      nextPaymentAt: nextPaymentAt.toISOString(),
      cardPreapprovalId: row.id,
    },
  });
  if (status !== tenant.status) {
    await recordStatusChange(tx, tenantId, {
      from: tenant.status,
      to: status,
      paidUntil: to,
      actorUserId: null,
    });
  }
  return true;
}

/**
 * Um `PENDING` autorizado depois de o vencimento mudar (Pix pago, teste estendido) ficou com o
 * `start_date` velho: o MP cobra cedo e soma um período que o hotel já tem. A varredura cancelaria
 * esse `PENDING`, mas o Dono concluiu o checkout antes. Fica o alerta para o admin decidir o
 * estorno; nada é cancelado sozinho (o cartão foi autorizado pelo Dono).
 *
 * O webhook da cobrança pode chegar antes do webhook do preapproval: a linha ainda está `PENDING`
 * e o vencimento já andou por causa do próprio cartão. Então, se o cartão já cobrou depois da
 * criação do `PENDING` (só um preapproval é o vigente, e os outros foram encerrados quando ele
 * nasceu), o que conta é o vencimento logo antes da primeira cobrança, o `period_start` dela.
 * Hotel em atraso naquela hora (`period_start` = a própria aprovação): nada empurrou o vencimento
 * além de agora, então o `start_date` não estava velho.
 */
async function flagStaleStart(
  tx: TenantTx,
  tenantId: string,
  row: { id: string; startDate: Date; createdAt: Date },
): Promise<void> {
  const tenant = await tx.tenant.findUniqueOrThrow({
    where: { id: tenantId },
    select: { trialEndsAt: true },
  });
  const subscription = await tx.subscription.findUnique({
    where: { tenantId },
    select: { currentPeriodEnd: true },
  });
  let paidUntil = paidUntilFrom({
    trialEndsAt: tenant.trialEndsAt,
    currentPeriodEnd: subscription?.currentPeriodEnd ?? null,
  });
  const firstCharge = await tx.subscriptionPayment.findFirst({
    where: { tenantId, method: 'CARD_MP', status: 'APPROVED', approvedAt: { gte: row.createdAt } },
    orderBy: [{ approvedAt: 'asc' }, { createdAt: 'asc' }],
    select: { periodStart: true, approvedAt: true },
  });
  if (firstCharge?.periodStart && firstCharge.approvedAt) {
    if (firstCharge.periodStart.getTime() <= firstCharge.approvedAt.getTime()) return;
    paidUntil = firstCharge.periodStart;
  }
  if (!pendingBaseChanged(row, paidUntil)) return;
  await alert(tx, tenantId, 'subscription.double_charge_possible', 'card_preapproval', row.id, {
    reason: 'card_start_stale',
    startDate: row.startDate.toISOString(),
    paidUntil: paidUntil.toISOString(),
  });
}

/**
 * O plano que o pendente confirma: o atual, se só o desconto de fundador mudou o valor; senão o
 * plano do mesmo ciclo que cobra esse valor; `null` se nenhum bate.
 */
async function pendingPlan(
  tx: TenantTx,
  tenantId: string,
  plan: PlanKey,
  cycle: BillingCycle,
  amount: number,
): Promise<PlanKey | null> {
  const subscription = await tx.subscription.findUnique({
    where: { tenantId },
    select: { founderDiscount: true },
  });
  const founder = subscription?.founderDiscount ?? false;
  if (chargeAmount(plan, cycle, founder) === amount) return plan;
  return planForAmount(cycle, founder, amount);
}

// ---------------------------------------------------------------------------
// Cobranças (authorized_payments)
// ---------------------------------------------------------------------------

/**
 * Reconsulta uma cobrança do preapproval e aplica (spec §5.1, 7 passos). Aprovada → linha
 * `CARD_MP` `APPROVED` e `creditSubscriptionPeriod`, uma vez só por cobrança
 * (`provider_authorized_payment_id` único, hotel travado). Recusada ou `recycling` →
 * `CARD_PAYMENT_FAILED` e audit. `scheduled`/`cancelled` → nada.
 */
export async function syncAuthorizedPayment(
  tenantId: string,
  authorizedPaymentId: string,
  deps: SubscriptionSyncDeps = {},
): Promise<AuthorizedPaymentOutcome> {
  const platform = resolvePlatform(deps);
  if (!platform) return 'IGNORED';
  const clock = deps.now ?? (() => new Date());

  // 1. A cobrança e o preapproval dela, que tem de ser deste hotel (vigente ou antigo).
  const ap: AuthorizedPayment | null = await orNotFound(() =>
    platform.client.getAuthorizedPayment(platform.accessToken, authorizedPaymentId),
  );
  if (!ap) return 'IGNORED';
  const card = await withTenant(tenantId, (tx) =>
    tx.cardPreapproval.findFirst({
      where: { tenantId, preapprovalId: ap.preapprovalId },
      select: { id: true },
    }),
  );
  if (!card) return 'IGNORED';

  // 2. Processada: só o `payment` aprovado conta.
  let outcome: 'approved' | 'failed' | 'other';
  let payment: MpPayment | null = null;
  if (ap.status === 'recycling') {
    outcome = 'failed';
  } else if (ap.status === 'processed' && ap.paymentId) {
    const paymentId = ap.paymentId;
    payment = await orNotFound(() => platform.client.getPayment(platform.accessToken, paymentId));
    if (!payment) return 'IGNORED';
    outcome =
      payment.status === 'approved'
        ? 'approved'
        : payment.status === 'rejected'
          ? 'failed'
          : 'other';
  } else {
    // 7. `scheduled`, `cancelled` ou processada sem pagamento: nada a fazer.
    outcome = 'other';
  }

  if (outcome === 'failed') {
    // 6. Não estende nada; um e-mail e um audit por cobrança.
    return withTenant(tenantId, async (tx) => {
      const queued = await enqueueBillingNotification(
        tx,
        tenantId,
        'CARD_PAYMENT_FAILED',
        cardFailedKey(ap.id),
        { amount: ap.amountCents },
      );
      if (!queued) return 'NOOP' as const;
      await recordAudit(tx, {
        actorUserId: null,
        action: 'subscription.card_payment_failed',
        entity: 'card_preapproval',
        entityId: card.id,
        metadata: { authorizedPaymentId: ap.id, providerStatus: payment?.status ?? ap.status },
      });
      return 'FAILED' as const;
    });
  }

  if (outcome === 'other' || !payment) {
    const existing = await withTenant(tenantId, (tx) =>
      tx.subscriptionPayment.findFirst({
        where: { tenantId, providerAuthorizedPaymentId: ap.id },
        select: { id: true },
      }),
    );
    return existing ? 'ALREADY' : 'NOOP';
  }

  // 3. Aprovada: credita uma vez, com o hotel travado. Antes, fora da transação, o
  // `next_payment_date` atual do MP (uma chamada; se falhar, segue com o gravado).
  const approved = payment;
  const mpNext = await fetchNextPaymentDate(platform, tenantId, ap.preapprovalId);
  const credited = await withTenant(
    tenantId,
    async (tx): Promise<{ outcome: AuthorizedPaymentOutcome; pixToCancel?: string | null }> => {
      const r = await creditCardPayment(tx, tenantId, card.id, ap, approved, clock(), mpNext);
      if (r !== 'APPROVED') return { outcome: r };
      // O período já está pago: um Pix aberto (gerado no atraso) seria cobrança em dobro. Encerra
      // aqui e cancela no MP depois do commit, como `startCardSubscription`.
      const pix = await tx.subscriptionPayment.findFirst({
        where: { tenantId, status: 'PENDING' },
        select: { id: true, providerPaymentId: true },
      });
      const closed = pix ? await cancelPending(tx, tenantId, pix.id, 'card_paid') : false;
      return { outcome: r, pixToCancel: closed ? (pix?.providerPaymentId ?? null) : null };
    },
  );
  if (credited.pixToCancel) {
    try {
      await platform.client.cancelPayment(platform.accessToken, credited.pixToCancel);
    } catch (error) {
      // Se o QR ainda for pago, entra como pagamento tardio (`subscription.late_payment`).
      console.error(
        JSON.stringify({ event: 'subscription.pix_cancel_failed', tenantId, code: mpCode(error) }),
      );
    }
  }
  return credited.outcome;
}

/**
 * O `next_payment_date` do preapproval, lido uma vez no crédito de uma cobrança aprovada.
 * `undefined` quando a leitura falha (MP fora, `NOT_FOUND`) ou o preapproval não é deste hotel:
 * o crédito segue com o `next_payment_at` gravado, ou sem ele.
 */
async function fetchNextPaymentDate(
  platform: PlatformMp,
  tenantId: string,
  preapprovalId: string,
): Promise<{ value: Date | null } | undefined> {
  try {
    const remote = await platform.client.getPreapproval(platform.accessToken, preapprovalId);
    if (remote.externalReference !== `sub:${tenantId}`) return undefined;
    return { value: remote.nextPaymentDate };
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'subscription.card_next_payment_unavailable',
        tenantId,
        code: mpCode(error),
      }),
    );
    return undefined;
  }
}

/** Passos 3 a 5 do `syncAuthorizedPayment`, na transação do chamador. */
async function creditCardPayment(
  tx: TenantTx,
  tenantId: string,
  cardId: string,
  ap: AuthorizedPayment,
  approved: MpPayment,
  now: Date,
  mpNext: { value: Date | null } | undefined,
): Promise<AuthorizedPaymentOutcome> {
  await lockTenant(tx, tenantId);
  const existing = await tx.subscriptionPayment.findFirst({
    where: { tenantId, providerAuthorizedPaymentId: ap.id },
    select: { id: true },
  });
  if (existing) return 'ALREADY';

  const row = await tx.cardPreapproval.findFirst({
    where: { id: cardId, tenantId },
    select: {
      id: true,
      status: true,
      cardPlan: true,
      cardCycle: true,
      cardAmount: true,
      startDate: true,
      nextPaymentAt: true,
    },
  });
  if (!row) return 'IGNORED';
  if (mpNext && (row.nextPaymentAt?.getTime() ?? null) !== (mpNext.value?.getTime() ?? null)) {
    await tx.cardPreapproval.update({
      where: { id: row.id },
      data: { nextPaymentAt: mpNext.value },
    });
  }
  const subscription = await tx.subscription.findUnique({
    where: { tenantId },
    select: { cardPreapprovalId: true, founderDiscount: true },
  });
  const amount = approved.amountCents;
  // Plano e ciclo do preapproval lidos agora: a troca de plano vale a partir desta cobrança. Se
  // o valor cobrado não é o `card_amount` (cobrança já agendada com o valor de antes da troca,
  // ou o desconto de fundador ainda não chegou ao MP), o plano é o que cobra esse valor.
  const plan = creditedPlan(row, subscription?.founderDiscount ?? false, amount);

  const inserted = await tx.$queryRaw<{ id: string; created_at: Date }[]>`
    insert into subscription_payment
      (id, tenant_id, plan, billing_cycle, amount, method, status, provider_payment_id,
       provider_authorized_payment_id, approved_at)
    values (${randomUUID()}::uuid, ${tenantId}::uuid, ${plan}::plan_key,
            ${row.cardCycle}::billing_cycle, ${amount}, 'CARD_MP', 'APPROVED',
            ${approved.id}, ${ap.id}, ${now})
    on conflict (provider_authorized_payment_id) do nothing
    returning id::text as id, created_at`;
  const created = inserted[0];
  if (!created) return 'ALREADY';

  const { planApplied } = await creditSubscriptionPeriod(
    tx,
    tenantId,
    {
      id: created.id,
      plan,
      billingCycle: row.cardCycle as BillingCycle,
      amount,
      createdAt: created.created_at,
    },
    now,
    // O MP repete o dia do `start_date`: o fim do período fica ao menos 3 dias depois da próxima
    // cobrança (`cardPeriodEnd`), calculada ou, se plausível, a que o MP informa (lida agora ou,
    // se a leitura falhou, a gravada no último sync).
    { cardAnchor: row.startDate, cardMpNext: mpNext ? mpNext.value : row.nextPaymentAt },
  );

  // 4. O dinheiro entrou: credita mesmo com valor diferente, e avisa.
  if (amount !== row.cardAmount) {
    await alert(
      tx,
      tenantId,
      'subscription.card_amount_mismatch',
      'subscription_payment',
      created.id,
      { expected: row.cardAmount, received: amount, plan, cardPlan: row.cardPlan },
    );
  }
  // 5. Cobrança de preapproval que não é o vigente (substituído ou cancelado).
  if (subscription?.cardPreapprovalId !== row.id || row.status === 'CANCELLED') {
    await alert(
      tx,
      tenantId,
      'subscription.card_late_payment',
      'subscription_payment',
      created.id,
      {
        cardPreapprovalId: row.id,
        cardStatus: row.status,
        plan,
        billingCycle: row.cardCycle,
        amount,
        planApplied,
      },
    );
  }
  return 'APPROVED';
}

// ---------------------------------------------------------------------------
// Estorno e contestação
// ---------------------------------------------------------------------------

/**
 * O `payment` de uma linha `CARD_MP` foi estornado, contestado ou está em mediação: grava
 * `reversed_at` e `reversal_status` e alerta. O período não é recalculado: o admin decide. Uma
 * mediação que terminou a favor da plataforma (o payment volta a `approved`) limpa as duas colunas
 * e alerta `card_payment_reversal_resolved`.
 */
export async function syncCardPaymentReversal(
  tenantId: string,
  subscriptionPaymentId: string,
  deps: SubscriptionSyncDeps = {},
): Promise<ReversalOutcome> {
  const platform = resolvePlatform(deps);
  if (!platform) return 'IGNORED';
  const clock = deps.now ?? (() => new Date());

  const local = await withTenant(tenantId, (tx) =>
    tx.subscriptionPayment.findFirst({
      where: {
        id: subscriptionPaymentId,
        tenantId,
        method: 'CARD_MP',
        providerPaymentId: { not: null },
      },
      select: { providerPaymentId: true },
    }),
  );
  if (!local?.providerPaymentId) return 'IGNORED';
  const providerPaymentId = local.providerPaymentId;

  const remote = await orNotFound(() =>
    platform.client.getPayment(platform.accessToken, providerPaymentId),
  );
  if (!remote) return 'IGNORED';
  if (remote.status === 'approved') {
    return withTenant(tenantId, async (tx): Promise<ReversalOutcome> => {
      const { count } = await tx.subscriptionPayment.updateMany({
        where: { id: subscriptionPaymentId, tenantId, reversalStatus: 'in_mediation' },
        data: { reversalStatus: null, reversedAt: null },
      });
      if (count === 0) return 'NOOP';
      await alert(
        tx,
        tenantId,
        'subscription.card_payment_reversal_resolved',
        'subscription_payment',
        subscriptionPaymentId,
        { previous: 'in_mediation', status: remote.status },
      );
      return 'RESOLVED';
    });
  }
  if (!REVERSAL_STATUSES.has(remote.status)) return 'NOOP';
  const status = remote.status;

  return withTenant(tenantId, async (tx): Promise<ReversalOutcome> => {
    const row = await tx.subscriptionPayment.findFirst({
      where: { id: subscriptionPaymentId, tenantId },
      select: { id: true, reversedAt: true, reversalStatus: true },
    });
    if (!row) return 'IGNORED';
    const { count } = await tx.subscriptionPayment.updateMany({
      where: {
        id: row.id,
        tenantId,
        OR: [{ reversalStatus: null }, { reversalStatus: { not: status } }],
      },
      data: { reversalStatus: status, reversedAt: row.reversedAt ?? clock() },
    });
    if (count === 0) return 'NOOP';
    await alert(
      tx,
      tenantId,
      'subscription.card_payment_reversed',
      'subscription_payment',
      row.id,
      {
        status,
        previous: row.reversalStatus,
      },
    );
    return 'REVERSED';
  });
}
