/**
 * Cobrança recorrente no cartão (Fase 6B, spec §5.1): ativar, cancelar e trocar o plano de um
 * preapproval na conta Mercado Pago da plataforma. Sempre o token da plataforma
 * (`getPlatformMp()`), nunca o OAuth do hotel.
 *
 * Como `createSubscriptionCharge`, sem HTTP dentro de transação: intenção numa transação curta com
 * o hotel travado, MP fora dela, e o resultado gravado noutra transação curta.
 *
 * Nenhum dado do cartão passa por aqui. O `payerEmail` vai só ao MP: nunca em banco, audit ou log.
 * A flag `MP_PLATFORM_CARD_ENABLED` controla só a ativação nova; cancelar e trocar o plano
 * funcionam sempre que a plataforma existe.
 */
import { z } from 'zod';

import { getEnv } from '@/env';
import { recordAudit } from '@/modules/audit/audit';
import { MpError } from '@/modules/payments/mp/client';
import { requireMembership } from '@/server/auth/session';
import { withTenant, type TenantTx } from '@/server/db/tenant';

import { RoomLimitError } from './gates';
import { chargeAmount, PLANS, ROOM_TOLERANCE, type BillingCycle, type PlanKey } from './plans';
import { getPlatformMp, type PlatformMp } from './platform-mp';
import { paidUntilFrom } from './state';
import {
  BillingDocumentMissingError,
  cancelPending,
  platformNotificationUrl,
} from './subscription';
import type { SubscriptionSyncDeps } from './subscription-sync';

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
/** O cartão é cobrado 3 dias antes do vencimento (o dia do vencimento já é atraso). */
const START_BEFORE_DUE_MS = 3 * DAY;
/** Sem tempo até o vencimento − 3 dias, a primeira cobrança sai logo. */
const START_SOON_MS = 10 * MIN;
/** Um `PENDING` igual é reaproveitado por 24 h. */
const PENDING_REUSE_MS = DAY;
const REASON_MAX = 60;

export class CardSubscriptionUnavailableError extends Error {
  constructor() {
    super('Pagamento no cartão ainda não está disponível.');
    this.name = 'CardSubscriptionUnavailableError';
  }
}

export class CardAlreadyActiveError extends Error {
  constructor() {
    super('A cobrança automática no cartão já está ativa.');
    this.name = 'CardAlreadyActiveError';
  }
}

export class CardStartFailedError extends Error {
  constructor() {
    super('Não deu para ativar o cartão agora. Tente de novo em alguns minutos.');
    this.name = 'CardStartFailedError';
  }
}

export class CardCancelFailedError extends Error {
  constructor() {
    super('Não deu para cancelar no Mercado Pago. Tente de novo.');
    this.name = 'CardCancelFailedError';
  }
}

export const CARD_PLAN_CHANGE_FAILED =
  'Não deu para atualizar o valor no Mercado Pago. Tente de novo.';
export const CARD_PLAN_CHANGE_PAUSED = 'Reative o cartão no Mercado Pago antes de trocar de plano.';
export const CARD_PLAN_CHANGE_INACTIVE = 'A cobrança automática no cartão não está ativa.';

export class CardPlanChangeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CardPlanChangeError';
  }
}

export type CardDeps = SubscriptionSyncDeps & {
  /** Só para testes: substitui o `APP_URL` do ambiente no `back_url` e na `notification_url`. */
  appUrl?: string;
};

// ---------------------------------------------------------------------------
// Regras puras
// ---------------------------------------------------------------------------

/** `paidUntil − 3 dias`, ou agora + 10 min se essa data já passou. */
export function cardStartDate(paidUntil: Date, now: Date): Date {
  const base = paidUntil.getTime() - START_BEFORE_DUE_MS;
  return new Date(base > now.getTime() ? base : now.getTime() + START_SOON_MS);
}

/**
 * O vencimento mudou depois da criação do `PENDING` (um Pix pago, um teste estendido). A base é o
 * que conta, não o relógio: quando o `start_date` gravado veio de "agora + 10 min", o `PENDING`
 * vale enquanto o vencimento não muda.
 */
export function pendingBaseChanged(
  row: { startDate: Date; createdAt: Date },
  paidUntil: Date,
): boolean {
  const base = paidUntil.getTime() - START_BEFORE_DUE_MS;
  return base !== row.startDate.getTime() && base > row.createdAt.getTime();
}

export function canReusePending(
  row: { plan: PlanKey; cycle: BillingCycle; amount: number; startDate: Date; createdAt: Date },
  want: { plan: PlanKey; cycle: BillingCycle; amount: number; paidUntil: Date },
  now: Date,
): boolean {
  return (
    row.plan === want.plan &&
    row.cycle === want.cycle &&
    row.amount === want.amount &&
    now.getTime() - row.createdAt.getTime() < PENDING_REUSE_MS &&
    !pendingBaseChanged(row, want.paidUntil)
  );
}

export function cardReason(plan: PlanKey, cycle: BillingCycle): string {
  const reason = `Phzm Hotel – plano ${PLANS[plan].label} ${cycle === 'YEARLY' ? 'anual' : 'mensal'}`;
  return reason.slice(0, REASON_MAX);
}

/** Meses entre as cobranças: o anual é um preapproval de 12 em 12 meses. */
export function cardFrequency(cycle: BillingCycle): 1 | 12 {
  return cycle === 'YEARLY' ? 12 : 1;
}

// ---------------------------------------------------------------------------
// Apoio
// ---------------------------------------------------------------------------

const planKey = z.enum(['ESSENCIAL', 'POUSADA', 'HOTEL']);
const startInput = z.object({
  plan: planKey,
  cycle: z.enum(['MONTHLY', 'YEARLY']),
  payerEmail: z.email().max(254),
});
const changeInput = z.object({ plan: planKey });

function resolvePlatform(deps: CardDeps): PlatformMp | null {
  return deps.platform === undefined ? getPlatformMp() : deps.platform;
}

function mpCode(error: unknown): string {
  return error instanceof MpError ? error.code : 'UNEXPECTED';
}

async function lockTenant(tx: TenantTx, tenantId: string): Promise<{ trialEndsAt: Date }> {
  const rows = await tx.$queryRaw<{ trial_ends_at: Date }[]>`
    select trial_ends_at from tenant where id = ${tenantId}::uuid for update`;
  return { trialEndsAt: rows[0]!.trial_ends_at };
}

async function requireRoomsFit(tx: TenantTx, tenantId: string, plan: PlanKey): Promise<void> {
  // Pagar tira o hotel do teste: vale o limite do plano pago em todo status (D5 da 6A).
  const limit = PLANS[plan].rooms + ROOM_TOLERANCE;
  const active = await tx.room.count({ where: { tenantId, active: true } });
  if (active > limit) throw new RoomLimitError(limit);
}

/** Fecha no banco um `PENDING` que será (ou já foi) cancelado no MP. */
async function closePendingRow(
  tx: TenantTx,
  row: { id: string; tenantId: string },
  actorUserId: string | null,
  reason: 'replaced' | 'superseded',
  now: Date,
): Promise<void> {
  const { count } = await tx.cardPreapproval.updateMany({
    where: { id: row.id, tenantId: row.tenantId, status: 'PENDING' },
    data: { status: 'CANCELLED', cancelledAt: now, initPoint: null },
  });
  if (count === 0) return;
  await recordAudit(tx, {
    actorUserId,
    action: 'subscription.card_status_changed',
    entity: 'card_preapproval',
    entityId: row.id,
    metadata: { from: 'PENDING', to: 'CANCELLED', reason },
  });
}

/** Cancela no MP sem derrubar o fluxo: a varredura e o sync fecham o que sobrar. */
async function cancelInMpQuietly(
  platform: PlatformMp,
  tenantId: string,
  preapprovalIds: string[],
): Promise<void> {
  for (const id of preapprovalIds) {
    try {
      await platform.client.updatePreapproval(platform.accessToken, id, { status: 'cancelled' });
    } catch (error) {
      console.error(
        JSON.stringify({ event: 'subscription.card_cancel_failed', tenantId, code: mpCode(error) }),
      );
    }
  }
}

async function cancelPixQuietly(
  platform: PlatformMp,
  tenantId: string,
  providerPaymentId: string | null,
): Promise<void> {
  if (!providerPaymentId) return;
  try {
    await platform.client.cancelPayment(platform.accessToken, providerPaymentId);
  } catch (error) {
    console.error(
      JSON.stringify({ event: 'subscription.pix_cancel_failed', tenantId, code: mpCode(error) }),
    );
  }
}

// ---------------------------------------------------------------------------
// Ativar
// ---------------------------------------------------------------------------

/**
 * Cria (ou devolve) o checkout do cartão recorrente. O cliente redireciona para o `initPoint`.
 * Recusas: flag desligada ou sem plataforma, sem documento, quartos acima do plano, cartão já
 * autorizado ou pausado.
 */
export async function startCardSubscription(
  headers: Headers,
  slug: string,
  rawInput: unknown,
  deps: CardDeps = {},
): Promise<{ initPoint: string }> {
  const { tenantId, userId } = await requireMembership(headers, slug, 'billing.manage');
  const platform = resolvePlatform(deps);
  if (process.env.MP_PLATFORM_CARD_ENABLED !== '1' || !platform) {
    throw new CardSubscriptionUnavailableError();
  }
  const { plan, cycle, payerEmail } = startInput.parse(rawInput) as {
    plan: PlanKey;
    cycle: BillingCycle;
    payerEmail: string;
  };
  const clock = deps.now ?? (() => new Date());
  const appUrl = (deps.appUrl ?? getEnv().APP_URL).replace(/\/+$/, '');

  // 1. Intenção, com o hotel travado.
  const intent = await withTenant(tenantId, async (tx) => {
    const { trialEndsAt } = await lockTenant(tx, tenantId);
    const subscription = await tx.subscription.findUnique({
      where: { tenantId },
      select: { founderDiscount: true, billingDocumentEnc: true, currentPeriodEnd: true },
    });
    if (!subscription?.billingDocumentEnc) throw new BillingDocumentMissingError();
    await requireRoomsFit(tx, tenantId, plan);

    const active = await tx.cardPreapproval.findFirst({
      where: { tenantId, status: { in: ['AUTHORIZED', 'PAUSED'] } },
      select: { id: true },
    });
    if (active) throw new CardAlreadyActiveError();

    const now = clock();
    const paidUntil = paidUntilFrom({
      trialEndsAt,
      currentPeriodEnd: subscription.currentPeriodEnd,
    });
    const amount = chargeAmount(plan, cycle, subscription.founderDiscount);
    const want = { plan, cycle, amount, paidUntil };

    const pendings = await tx.cardPreapproval.findMany({
      where: { tenantId, status: 'PENDING' },
      orderBy: { createdAt: 'desc' },
    });
    const reusable = pendings.find(
      (p) =>
        p.initPoint &&
        canReusePending(
          {
            plan: p.cardPlan,
            cycle: p.cardCycle,
            amount: p.cardAmount,
            startDate: p.startDate,
            createdAt: p.createdAt,
          },
          want,
          now,
        ),
    );
    if (reusable?.initPoint) return { kind: 'existing' as const, initPoint: reusable.initPoint };

    // Qualquer outro PENDING sai: no banco agora, no MP depois (fora da transação).
    for (const p of pendings) await closePendingRow(tx, p, userId, 'replaced', now);
    return {
      kind: 'create' as const,
      amount,
      startDate: cardStartDate(paidUntil, now),
      toCancel: pendings.map((p) => p.preapprovalId),
    };
  });
  if (intent.kind === 'existing') return { initPoint: intent.initPoint };

  // 2. MP fora de transação.
  await cancelInMpQuietly(platform, tenantId, intent.toCancel);
  let created;
  try {
    created = await platform.client.createPreapproval(platform.accessToken, {
      reason: cardReason(plan, cycle),
      externalReference: `sub:${tenantId}`,
      payerEmail,
      frequency: cardFrequency(cycle),
      amountCents: intent.amount,
      startDate: intent.startDate,
      backUrl: `${appUrl}/${slug}/assinatura?cartao=retorno`,
      notificationUrl: platformNotificationUrl(appUrl) ?? undefined,
    });
  } catch (error) {
    console.error(
      JSON.stringify({ event: 'subscription.card_create_failed', tenantId, code: mpCode(error) }),
    );
    throw new CardStartFailedError();
  }
  const initPoint = created.initPoint;
  if (!initPoint) {
    console.error(JSON.stringify({ event: 'subscription.card_create_no_init_point', tenantId }));
    await cancelInMpQuietly(platform, tenantId, [created.id]);
    throw new CardStartFailedError();
  }

  // 3. Grava o preapproval, aponta a assinatura para ele e encerra o Pix aberto.
  const result = await withTenant(tenantId, async (tx) => {
    await lockTenant(tx, tenantId);
    const now = clock();
    // Outra ativação terminou no meio do caminho: a autorizada vence, a nossa sai.
    const active = await tx.cardPreapproval.findFirst({
      where: { tenantId, status: { in: ['AUTHORIZED', 'PAUSED'] } },
      select: { id: true },
    });
    if (active) return { kind: 'conflict' as const };
    const concurrent = await tx.cardPreapproval.findMany({
      where: { tenantId, status: 'PENDING' },
      select: { id: true, tenantId: true, preapprovalId: true },
    });
    for (const p of concurrent) await closePendingRow(tx, p, userId, 'superseded', now);

    const row = await tx.cardPreapproval.create({
      data: {
        tenantId,
        preapprovalId: created.id,
        status: 'PENDING',
        cardPlan: plan,
        cardCycle: cycle,
        cardAmount: intent.amount,
        startDate: intent.startDate,
        initPoint,
        createdAt: now,
      },
      select: { id: true },
    });
    await tx.subscription.update({
      where: { tenantId },
      data: { cardPreapprovalId: row.id },
    });
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'subscription.card_started',
      entity: 'card_preapproval',
      entityId: row.id,
      metadata: { plan, cycle, amount: intent.amount },
    });

    // Ativar o cartão encerra o Pix aberto (como D13 da 6A).
    const pix = await tx.subscriptionPayment.findFirst({
      where: { tenantId, status: 'PENDING' },
      select: { id: true, providerPaymentId: true },
    });
    const pixClosed = pix ? await cancelPending(tx, tenantId, pix.id, 'card_started') : false;
    return {
      kind: 'created' as const,
      toCancel: concurrent.map((p) => p.preapprovalId),
      pixToCancel: pixClosed ? (pix?.providerPaymentId ?? null) : null,
    };
  });

  if (result.kind === 'conflict') {
    await cancelInMpQuietly(platform, tenantId, [created.id]);
    throw new CardAlreadyActiveError();
  }
  await cancelInMpQuietly(platform, tenantId, result.toCancel);
  await cancelPixQuietly(platform, tenantId, result.pixToCancel);
  return { initPoint };
}

// ---------------------------------------------------------------------------
// Cancelar
// ---------------------------------------------------------------------------

/**
 * Cancela o preapproval vigente no MP e depois no banco. O período já pago continua; o hotel volta
 * a pagar por Pix. Sem autenticação: o Dono passa por `cancelCardSubscription`, o admin da
 * plataforma pela própria checagem. Funciona com a flag desligada.
 */
export async function cancelCardSubscriptionCore(
  tenantId: string,
  by: 'owner' | 'admin',
  actorUserId: string,
  deps: CardDeps = {},
): Promise<'CANCELLED' | 'NOOP'> {
  const platform = resolvePlatform(deps);
  if (!platform) throw new CardSubscriptionUnavailableError();
  const clock = deps.now ?? (() => new Date());

  const current = await withTenant(tenantId, async (tx) => {
    const subscription = await tx.subscription.findUnique({
      where: { tenantId },
      select: { cardPreapproval: { select: { id: true, preapprovalId: true, status: true } } },
    });
    return subscription?.cardPreapproval ?? null;
  });
  if (!current || current.status === 'CANCELLED') return 'NOOP';

  try {
    await platform.client.updatePreapproval(platform.accessToken, current.preapprovalId, {
      status: 'cancelled',
    });
  } catch (error) {
    // Já cancelado no MP (o MP recusa mudar um cancelado): só falta fechar no banco.
    let alreadyCancelled = false;
    try {
      const remote = await platform.client.getPreapproval(
        platform.accessToken,
        current.preapprovalId,
      );
      alreadyCancelled = remote.status === 'cancelled';
    } catch {
      alreadyCancelled = false;
    }
    if (!alreadyCancelled) {
      console.error(
        JSON.stringify({ event: 'subscription.card_cancel_failed', tenantId, code: mpCode(error) }),
      );
      throw new CardCancelFailedError();
    }
  }

  return withTenant(tenantId, async (tx) => {
    const { count } = await tx.cardPreapproval.updateMany({
      where: { id: current.id, tenantId, status: { not: 'CANCELLED' } },
      data: { status: 'CANCELLED', cancelledAt: clock(), initPoint: null },
    });
    if (count === 0) {
      // Fechada entre a leitura e aqui. Se foi o sync (o webhook do nosso cancelamento chegou
      // antes), ele gravou `by: 'provider'`: o cancelamento foi deste ator e o audit dele fica.
      // Se foi outro Dono/admin, o audit dele já existe e este é só um NOOP.
      const ours = await tx.auditLog.findFirst({
        where: {
          action: 'subscription.card_cancelled',
          entityId: current.id,
          OR: [
            { metadata: { path: ['by'], equals: 'owner' } },
            { metadata: { path: ['by'], equals: 'admin' } },
          ],
        },
        select: { id: true },
      });
      if (ours) return 'NOOP' as const;
    }
    await recordAudit(tx, {
      actorUserId,
      action: 'subscription.card_cancelled',
      entity: 'card_preapproval',
      entityId: current.id,
      metadata: { by },
    });
    return 'CANCELLED' as const;
  });
}

/** O Dono cancela a cobrança automática no cartão. */
export async function cancelCardSubscription(
  headers: Headers,
  slug: string,
  deps: CardDeps = {},
): Promise<'CANCELLED' | 'NOOP'> {
  const { tenantId, userId } = await requireMembership(headers, slug, 'billing.manage');
  return cancelCardSubscriptionCore(tenantId, 'owner', userId, deps);
}

// ---------------------------------------------------------------------------
// Trocar o plano
// ---------------------------------------------------------------------------

/**
 * Troca o plano do cartão ativo, no mesmo ciclo. O valor novo vale a partir da próxima cobrança;
 * `Subscription.plan` muda quando ela for aprovada (a linha `CARD_MP` usa o `card_plan`).
 * `card_amount_pending` cobre a queda entre o MP e o banco (o sync compara).
 */
export async function changeCardPlan(
  headers: Headers,
  slug: string,
  rawInput: unknown,
  deps: CardDeps = {},
): Promise<{ plan: PlanKey; amount: number }> {
  const { tenantId, userId } = await requireMembership(headers, slug, 'billing.manage');
  const { plan } = changeInput.parse(rawInput) as { plan: PlanKey };
  const platform = resolvePlatform(deps);
  if (!platform) throw new CardSubscriptionUnavailableError();

  // 1. Valida e grava o valor pendente, com o hotel travado.
  const intent = await withTenant(tenantId, async (tx) => {
    await lockTenant(tx, tenantId);
    const subscription = await tx.subscription.findUnique({
      where: { tenantId },
      select: {
        founderDiscount: true,
        cardPreapproval: {
          select: {
            id: true,
            preapprovalId: true,
            status: true,
            cardPlan: true,
            cardCycle: true,
            cardAmount: true,
          },
        },
      },
    });
    const card = subscription?.cardPreapproval;
    if (!subscription || !card) throw new CardPlanChangeError(CARD_PLAN_CHANGE_INACTIVE);
    if (card.status === 'PAUSED') throw new CardPlanChangeError(CARD_PLAN_CHANGE_PAUSED);
    if (card.status !== 'AUTHORIZED') throw new CardPlanChangeError(CARD_PLAN_CHANGE_INACTIVE);
    await requireRoomsFit(tx, tenantId, plan);

    const amount = chargeAmount(plan, card.cardCycle, subscription.founderDiscount);
    if (plan === card.cardPlan && amount === card.cardAmount) {
      return { kind: 'same' as const, amount };
    }
    await tx.cardPreapproval.update({
      where: { id: card.id },
      data: { cardAmountPending: amount },
    });
    return { kind: 'change' as const, card, amount };
  });
  if (intent.kind === 'same') return { plan, amount: intent.amount };
  const { card, amount } = intent;

  // 2. MP fora de transação.
  try {
    await platform.client.updatePreapproval(platform.accessToken, card.preapprovalId, {
      amountCents: amount,
    });
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'subscription.card_amount_change_failed',
        tenantId,
        code: mpCode(error),
      }),
    );
    await withTenant(tenantId, (tx) =>
      tx.cardPreapproval.updateMany({
        where: { id: card.id, tenantId, cardAmountPending: amount },
        data: { cardAmountPending: null },
      }),
    );
    throw new CardPlanChangeError(CARD_PLAN_CHANGE_FAILED);
  }

  // 3. Plano e valor mudam juntos, depois do MP.
  await withTenant(tenantId, async (tx) => {
    await tx.cardPreapproval.update({
      where: { id: card.id },
      data: { cardPlan: plan, cardAmount: amount, cardAmountPending: null },
    });
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'subscription.card_amount_changed',
      entity: 'card_preapproval',
      entityId: card.id,
      metadata: { from: card.cardAmount, to: amount, plan },
    });
  });
  return { plan, amount };
}
