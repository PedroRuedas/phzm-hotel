/**
 * Administração da plataforma (Fase 6A, §5.5 e D9): a tela mínima `/admin/assinaturas`.
 *
 * - Quem é admin: o id do usuário da sessão em `PLATFORM_ADMIN_USER_IDS` (lista separada por
 *   vírgula, lida a cada chamada). Lista vazia ou ausente: ninguém. Fora dela, ou sem sessão,
 *   `NotFoundError`: a tela responde 404, igual a uma rota que não existe. Por id, nunca por
 *   e-mail: o e-mail do cadastro não é verificado, então quem cadastrasse primeiro um e-mail da
 *   lista viraria admin. O id sai de `pnpm admin:id <email>` depois de a conta existir.
 * - Leitura entre hotéis só pela função `SECURITY DEFINER` `platform_subscription_overview()`;
 *   o web nunca usa a credencial de dono.
 * - Cada ação roda em `withTenant(tenantId)` e audita no hotel com o admin como ator (só o id,
 *   nunca o e-mail).
 * - Cartão (Fase 6B, spec §5.1 e §7): o admin cancela a cobrança automática pelo mesmo núcleo do
 *   Dono; o fundador muda o valor do preapproval no MP (fora da transação); com cartão autorizado
 *   e nenhuma cobrança aprovada, o teste não é estendido.
 */
import { z } from 'zod';

import type {
  CardSubscriptionStatus,
  PlanKey as DbPlanKey,
  TenantStatus,
} from '@/generated/prisma/enums';
import { recordAudit } from '@/modules/audit/audit';
import { MpError } from '@/modules/payments/mp/client';
import { getAuth } from '@/server/auth/auth';
import { NotFoundError } from '@/server/auth/errors';
import { db } from '@/server/db/client';
import { withTenant } from '@/server/db/tenant';

import { cancelCardSubscriptionCore } from './card-subscription';
import { chargeAmount } from './plans';
import { getPlatformMp, type PlatformMp } from './platform-mp';
import { paidUntilFrom, subscriptionState } from './state';
import { recordStatusChange } from './status-change';
import { approveSubscriptionPayment } from './subscription-sync';

const DAY_MS = 24 * 60 * 60 * 1000;

export const TRIAL_EXTENSION_CARD_BLOCKED =
  'Cancele a cobrança automática antes de estender o teste.';

/**
 * Cartão autorizado sem nenhuma cobrança aprovada: o `start_date` foi calculado do fim do teste e
 * o MP cobraria antes do fim estendido (spec 6B §5.1). O admin cancela o cartão antes.
 */
export class TrialExtensionBlockedError extends Error {
  constructor() {
    super(TRIAL_EXTENSION_CARD_BLOCKED);
    this.name = 'TrialExtensionBlockedError';
  }
}

export type PlatformAdminDeps = {
  now?: () => Date;
  /** Só para testes: cliente e token da plataforma (`null` = sem plataforma). */
  platform?: PlatformMp | null;
};

/** Ids de `PLATFORM_ADMIN_USER_IDS`, sem espaços e sem as entradas vazias. */
function platformAdminUserIds(): Set<string> {
  const raw = process.env.PLATFORM_ADMIN_USER_IDS ?? '';
  return new Set(
    raw
      .split(',')
      .map((id) => id.trim())
      .filter((id) => id.length > 0),
  );
}

/** Sessão válida de um usuário da lista; senão `NotFoundError` (a rota "não existe"). */
export async function requirePlatformAdmin(
  headers: Headers,
): Promise<{ userId: string; email: string }> {
  const admins = platformAdminUserIds();
  if (admins.size === 0) throw new NotFoundError();
  const session = await getAuth().api.getSession({ headers });
  if (!session) throw new NotFoundError();
  if (!admins.has(session.user.id)) throw new NotFoundError();
  return { userId: session.user.id, email: session.user.email };
}

export type SubscriptionOverviewRow = {
  tenantId: string;
  slug: string;
  name: string;
  status: TenantStatus;
  trialEndsAt: Date;
  currentPeriodEnd: Date | null;
  plan: DbPlanKey;
  founderDiscount: boolean;
  activeRooms: number;
  pendingAmount: number | null;
  pendingCreatedAt: Date | null;
  /** Preapproval vigente (`subscription.card_preapproval_id`); `null` sem cartão. */
  cardStatus: CardSubscriptionStatus | null;
  /** Centavos que o MP cobra hoje. */
  cardAmount: number | null;
  /** Centavos que ainda não chegaram ao MP (troca de plano ou fundador em curso, ou recusa). */
  cardAmountPending: number | null;
};

/** Hotéis, status, datas e a última cobrança pendente, pela função `SECURITY DEFINER`. */
export async function listSubscriptionsOverview(
  headers: Headers,
): Promise<SubscriptionOverviewRow[]> {
  await requirePlatformAdmin(headers);
  const rows = await db.$queryRaw<
    {
      tenant_id: string;
      slug: string;
      name: string;
      status: TenantStatus;
      trial_ends_at: Date;
      current_period_end: Date | null;
      plan: DbPlanKey;
      founder_discount: boolean;
      active_rooms: number;
      pending_amount: number | null;
      pending_created_at: Date | null;
      card_status: CardSubscriptionStatus | null;
      card_amount: number | null;
      card_amount_pending: number | null;
    }[]
  >`select tenant_id::text as tenant_id, slug, name, status::text as status, trial_ends_at,
           current_period_end, plan::text as plan, founder_discount, active_rooms,
           pending_amount, pending_created_at, card_status, card_amount, card_amount_pending
      from public.platform_subscription_overview()`;
  return rows.map((r) => ({
    tenantId: r.tenant_id,
    slug: r.slug,
    name: r.name,
    status: r.status,
    trialEndsAt: r.trial_ends_at,
    currentPeriodEnd: r.current_period_end,
    plan: r.plan,
    founderDiscount: r.founder_discount,
    activeRooms: r.active_rooms,
    pendingAmount: r.pending_amount,
    pendingCreatedAt: r.pending_created_at,
    cardStatus: r.card_status,
    cardAmount: r.card_amount,
    cardAmountPending: r.card_amount_pending,
  }));
}

const tenantIdSchema = z.uuid();

const manualPaymentInput = z.object({
  tenantId: tenantIdSchema,
  plan: z.enum(['ESSENCIAL', 'POUSADA', 'HOTEL']),
  billingCycle: z.enum(['MONTHLY', 'YEARLY']),
  /** Centavos (teto do `Int` do Postgres). */
  amount: z.number().int().positive().max(2_147_483_647),
});

const founderInput = z.object({ tenantId: tenantIdSchema, on: z.boolean() });

const cancelCardInput = z.object({ tenantId: tenantIdSchema });

const extendTrialInput = z.object({
  tenantId: tenantIdSchema,
  days: z.number().int().min(1).max(60),
});

/**
 * Pagamento recebido fora do MP (Pix na chave da Phzm): grava um `MANUAL` e o aprova pela
 * mesma `approveSubscriptionPayment` do webhook (trava do hotel, período e status).
 *
 * Um Pix `PENDING` do hotel é encerrado antes (só pode haver um pendente, e o hotel já pagou);
 * o cancelamento no MP fica fora da transação. Se aquele Pix ainda for pago, a aprovação tardia
 * credita os dias com o alerta `subscription.late_payment`.
 */
export async function confirmManualPayment(
  headers: Headers,
  rawInput: unknown,
  deps: PlatformAdminDeps = {},
): Promise<{ paymentId: string; status: TenantStatus }> {
  const { userId } = await requirePlatformAdmin(headers);
  const input = manualPaymentInput.parse(rawInput);
  const now = (deps.now ?? (() => new Date()))();

  const result = await withTenant(input.tenantId, async (tx) => {
    const locked = await tx.$queryRaw<
      { id: string }[]
    >`select id from tenant where id = ${input.tenantId}::uuid for update`;
    if (locked.length === 0) throw new NotFoundError();

    const pending = await tx.subscriptionPayment.findFirst({
      where: { tenantId: input.tenantId, status: 'PENDING' },
      select: { id: true, providerPaymentId: true },
    });
    if (pending) {
      await tx.subscriptionPayment.updateMany({
        where: { id: pending.id, tenantId: input.tenantId, status: 'PENDING' },
        data: { status: 'CANCELLED' },
      });
      await recordAudit(tx, {
        actorUserId: userId,
        action: 'subscription.pix_cancelled',
        entity: 'subscription_payment',
        entityId: pending.id,
        metadata: { reason: 'manual_payment' },
      });
    }

    const created = await tx.subscriptionPayment.create({
      data: {
        tenantId: input.tenantId,
        plan: input.plan,
        billingCycle: input.billingCycle,
        amount: input.amount,
        method: 'MANUAL',
        status: 'PENDING',
      },
      select: { id: true },
    });
    await approveSubscriptionPayment(tx, input.tenantId, created.id, now);
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'subscription.manual_confirmed',
      entity: 'subscription_payment',
      entityId: created.id,
      metadata: { plan: input.plan, billingCycle: input.billingCycle, amount: input.amount },
    });
    const tenant = await tx.tenant.findUniqueOrThrow({
      where: { id: input.tenantId },
      select: { status: true },
    });
    return {
      paymentId: created.id,
      status: tenant.status,
      toCancel: pending?.providerPaymentId ?? null,
    };
  });

  if (result.toCancel) {
    const platform = deps.platform === undefined ? getPlatformMp() : deps.platform;
    try {
      await platform?.client.cancelPayment(platform.accessToken, result.toCancel);
    } catch (error) {
      const code = error instanceof MpError ? error.code : 'UNEXPECTED';
      console.error(
        JSON.stringify({
          event: 'subscription.pix_cancel_failed',
          tenantId: input.tenantId,
          code,
        }),
      );
    }
  }
  return { paymentId: result.paymentId, status: result.status };
}

export type FounderCardOutcome = 'updated' | 'pending' | null;

function mpCode(error: unknown): string {
  return error instanceof MpError ? error.code : 'UNEXPECTED';
}

/**
 * Liga ou desliga o preço de fundador (−50%). Vale para a próxima cobrança gerada.
 *
 * Com preapproval vigente não `CANCELLED` (spec 6B §5.1), o valor novo do cartão passa pelo mesmo
 * caminho da troca de plano: `card_amount_pending` gravado junto com o desconto, `updatePreapproval`
 * fora da transação e, com sucesso, `card_amount` atualizado e o pendente limpo. Se o MP recusar ou
 * falhar, o desconto fica gravado mesmo assim, o pendente também (o admin vê a divergência na lista
 * e o sync confirma se o valor chegou ao MP) e audita `subscription.card_amount_pending {reason}`.
 * `card` diz o que houve com o cartão: `null` sem cartão vigente ou sem mudança de valor.
 */
export async function setFounderDiscount(
  headers: Headers,
  rawInput: unknown,
  deps: PlatformAdminDeps = {},
): Promise<{ on: boolean; card: FounderCardOutcome }> {
  const { userId } = await requirePlatformAdmin(headers);
  const input = founderInput.parse(rawInput);

  const intent = await withTenant(input.tenantId, async (tx) => {
    const locked = await tx.$queryRaw<
      { id: string }[]
    >`select id from tenant where id = ${input.tenantId}::uuid for update`;
    if (locked.length === 0) throw new NotFoundError();
    const subscription = await tx.subscription.upsert({
      where: { tenantId: input.tenantId },
      create: { tenantId: input.tenantId, founderDiscount: input.on },
      update: { founderDiscount: input.on },
      select: {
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
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'subscription.founder_changed',
      entity: 'subscription',
      entityId: input.tenantId,
      metadata: { on: input.on },
    });

    const card = subscription.cardPreapproval;
    if (!card || card.status === 'CANCELLED') return null;
    const amount = chargeAmount(card.cardPlan, card.cardCycle, input.on);
    if (amount === card.cardAmount) {
      // O MP já cobra este valor: um pendente velho (recusa anterior) não vale mais.
      await tx.cardPreapproval.updateMany({
        where: { id: card.id, tenantId: input.tenantId, cardAmountPending: { not: null } },
        data: { cardAmountPending: null },
      });
      return null;
    }
    await tx.cardPreapproval.updateMany({
      where: { id: card.id, tenantId: input.tenantId },
      data: { cardAmountPending: amount },
    });
    return { card, amount };
  });
  if (!intent) return { on: input.on, card: null };
  const { card, amount } = intent;

  // MP fora de transação.
  const platform = deps.platform === undefined ? getPlatformMp() : deps.platform;
  let reason: string | null = null;
  if (!platform) {
    reason = 'NO_PLATFORM';
  } else {
    try {
      await platform.client.updatePreapproval(platform.accessToken, card.preapprovalId, {
        amountCents: amount,
      });
    } catch (error) {
      reason = mpCode(error);
    }
  }

  if (reason !== null) {
    await withTenant(input.tenantId, (tx) =>
      recordAudit(tx, {
        actorUserId: userId,
        action: 'subscription.card_amount_pending',
        entity: 'card_preapproval',
        entityId: card.id,
        metadata: { alert: true, reason, from: card.cardAmount, to: amount },
      }),
    );
    console.error(
      JSON.stringify({
        event: 'subscription.card_amount_pending',
        tenantId: input.tenantId,
        cardPreapprovalId: card.id,
        reason,
      }),
    );
    return { on: input.on, card: 'pending' };
  }

  await withTenant(input.tenantId, async (tx) => {
    // Só se o pendente ainda é o nosso: o sync pode ter confirmado antes (e auditado).
    const { count } = await tx.cardPreapproval.updateMany({
      where: { id: card.id, tenantId: input.tenantId, cardAmountPending: amount },
      data: { cardAmount: amount, cardAmountPending: null },
    });
    if (count === 0) return;
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'subscription.card_amount_changed',
      entity: 'card_preapproval',
      entityId: card.id,
      metadata: { from: card.cardAmount, to: amount, plan: card.cardPlan, by: 'admin' },
    });
  });
  return { on: input.on, card: 'updated' };
}

/**
 * Soma `days` (1..60) ao fim do teste e recalcula o status das datas (D8): um hotel restrito por
 * teste vencido pode voltar a `TRIAL`. Com período pago, o status segue o período.
 *
 * Recusa (`TrialExtensionBlockedError`) com preapproval vigente `AUTHORIZED` e nenhuma cobrança
 * `CARD_MP` aprovada. Um `PENDING` velho a varredura cancela (o `start_date` deixa de bater).
 */
export async function extendTrial(
  headers: Headers,
  rawInput: unknown,
  deps: PlatformAdminDeps = {},
): Promise<{ trialEndsAt: Date; status: TenantStatus }> {
  const { userId } = await requirePlatformAdmin(headers);
  const input = extendTrialInput.parse(rawInput);
  const now = (deps.now ?? (() => new Date()))();

  return withTenant(input.tenantId, async (tx) => {
    const locked = await tx.$queryRaw<
      { id: string }[]
    >`select id from tenant where id = ${input.tenantId}::uuid for update`;
    if (locked.length === 0) throw new NotFoundError();
    const tenant = await tx.tenant.findUniqueOrThrow({
      where: { id: input.tenantId },
      select: { status: true, trialEndsAt: true, timezone: true },
    });
    const subscription = await tx.subscription.findUnique({
      where: { tenantId: input.tenantId },
      select: { currentPeriodEnd: true, cardPreapproval: { select: { status: true } } },
    });
    if (subscription?.cardPreapproval?.status === 'AUTHORIZED') {
      const charged = await tx.subscriptionPayment.count({
        where: { tenantId: input.tenantId, method: 'CARD_MP', status: 'APPROVED' },
      });
      if (charged === 0) throw new TrialExtensionBlockedError();
    }

    const trialEndsAt = new Date(tenant.trialEndsAt.getTime() + input.days * DAY_MS);
    const status = subscriptionState(
      now,
      { trialEndsAt, currentPeriodEnd: subscription?.currentPeriodEnd ?? null },
      tenant.timezone,
    );
    await tx.tenant.updateMany({
      where: { id: input.tenantId },
      data: { trialEndsAt, status },
    });
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'subscription.trial_extended',
      entity: 'tenant',
      entityId: input.tenantId,
      metadata: { days: input.days, from: tenant.status, to: status },
    });
    if (status !== tenant.status) {
      await recordStatusChange(tx, input.tenantId, {
        from: tenant.status,
        to: status,
        paidUntil: paidUntilFrom({
          trialEndsAt,
          currentPeriodEnd: subscription?.currentPeriodEnd ?? null,
        }),
        actorUserId: userId,
      });
    }
    return { trialEndsAt, status };
  });
}

/**
 * O admin da plataforma cancela a cobrança automática no cartão de um hotel (spec 6B §7). Mesmo
 * núcleo do Dono, com `by: 'admin'`; o período já pago continua. Funciona com a flag desligada.
 */
export async function cancelCardSubscriptionAdmin(
  headers: Headers,
  rawInput: unknown,
  deps: PlatformAdminDeps = {},
): Promise<'CANCELLED' | 'NOOP'> {
  const { userId } = await requirePlatformAdmin(headers);
  const input = cancelCardInput.parse(rawInput);
  const exists = await withTenant(input.tenantId, (tx) =>
    tx.tenant.findUnique({ where: { id: input.tenantId }, select: { id: true } }),
  );
  if (!exists) throw new NotFoundError();
  return cancelCardSubscriptionCore(input.tenantId, 'admin', userId, deps);
}
