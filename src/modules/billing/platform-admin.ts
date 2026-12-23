/**
 * Administração da plataforma (Fase 6A, §5.5 e D9): a tela mínima `/admin/assinaturas`.
 *
 * - Quem é admin: o id do usuário da sessão em `PLATFORM_ADMIN_USER_IDS` (lista separada por
 *   vírgula, lida a cada chamada). Lista vazia ou ausente: ninguém. Fora dela, ou sem sessão,
 *   `NotFoundError`: a tela responde 404, igual a uma rota que não existe. Por id, nunca por
 *   e-mail: o e-mail do cadastro não é verificado, então quem cadastrasse primeiro um e-mail da
 *   lista viraria admin. O id sai de `pnpm admin:id <email>` depois de a conta existir.
 * - Leitura entre hotéis só pela função `SECURITY DEFINER` `platform_subscription_overview_v2()`;
 *   o web nunca usa a credencial de dono.
 * - Cada ação roda em `withTenant(tenantId)` e audita no hotel com o admin como ator (só o id,
 *   nunca o e-mail).
 */
import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import type { PlanKey as DbPlanKey, TenantStatus } from '@/generated/prisma/enums';
import { recordAudit } from '@/modules/audit/audit';
import { MpError } from '@/modules/payments/mp/client';
import { getAuth } from '@/server/auth/auth';
import { NotFoundError } from '@/server/auth/errors';
import { db } from '@/server/db/client';
import { withTenant, type TenantTx } from '@/server/db/tenant';

import { getPlatformMp, type PlatformMp } from './platform-mp';
import { subscriptionState } from './state';
import { approveSubscriptionPayment } from './subscription-sync';

const DAY_MS = 24 * 60 * 60 * 1000;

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
  timezone: string;
  status: TenantStatus;
  trialEndsAt: Date;
  currentPeriodEnd: Date | null;
  plan: DbPlanKey;
  founderDiscount: boolean;
  activeRooms: number;
  pendingAmount: number | null;
  pendingCreatedAt: Date | null;
  alertCount: number;
  lastAlertAction: string | null;
  lastAlertAt: Date | null;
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
      timezone: string;
      status: TenantStatus;
      trial_ends_at: Date;
      current_period_end: Date | null;
      plan: DbPlanKey;
      founder_discount: boolean;
      active_rooms: number;
      pending_amount: number | null;
      pending_created_at: Date | null;
      alert_count: number;
      last_alert_action: string | null;
      last_alert_at: Date | null;
    }[]
  >`select tenant_id::text as tenant_id, slug, name, timezone, status::text as status, trial_ends_at,
           current_period_end, plan::text as plan, founder_discount, active_rooms,
           pending_amount, pending_created_at, alert_count, last_alert_action, last_alert_at
      from public.platform_subscription_overview_v2()`;
  return rows.map((r) => ({
    tenantId: r.tenant_id,
    slug: r.slug,
    name: r.name,
    timezone: r.timezone,
    status: r.status,
    trialEndsAt: r.trial_ends_at,
    currentPeriodEnd: r.current_period_end,
    plan: r.plan,
    founderDiscount: r.founder_discount,
    activeRooms: r.active_rooms,
    pendingAmount: r.pending_amount,
    pendingCreatedAt: r.pending_created_at,
    alertCount: r.alert_count,
    lastAlertAction: r.last_alert_action,
    lastAlertAt: r.last_alert_at,
  }));
}

const tenantIdSchema = z.uuid();

const manualPaymentInput = z.object({
  tenantId: tenantIdSchema,
  plan: z.enum(['ESSENCIAL', 'POUSADA', 'HOTEL']),
  billingCycle: z.enum(['MONTHLY', 'YEARLY']),
  /** Centavos (teto do `Int` do Postgres). */
  amount: z.number().int().positive().max(2_147_483_647),
  idempotencyKey: z.uuid().optional(),
});

const founderInput = z.object({ tenantId: tenantIdSchema, on: z.boolean() });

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

    const providerPaymentId = `manual:${input.tenantId}:${input.idempotencyKey ?? randomUUID()}`;
    const existing = await tx.subscriptionPayment.findUnique({
      where: { providerPaymentId },
      select: { id: true, status: true },
    });
    if (existing?.status === 'APPROVED') {
      const tenant = await tx.tenant.findUniqueOrThrow({
        where: { id: input.tenantId },
        select: { status: true },
      });
      return { paymentId: existing.id, status: tenant.status, toCancel: null };
    }

    const toCancel = await cancelPendingPix(tx, input.tenantId, userId, 'manual_payment');

    const created = await tx.subscriptionPayment.create({
      data: {
        tenantId: input.tenantId,
        plan: input.plan,
        billingCycle: input.billingCycle,
        amount: input.amount,
        method: 'MANUAL',
        providerPaymentId,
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
      toCancel,
    };
  });

  await cancelPlatformPix(input.tenantId, result.toCancel, deps);
  return { paymentId: result.paymentId, status: result.status };
}

/** Encerra o Pix local e devolve o id remoto para cancelar após o commit. */
async function cancelPendingPix(
  tx: TenantTx,
  tenantId: string,
  userId: string,
  reason: 'manual_payment' | 'founder_changed',
  validAt?: Date,
): Promise<string | null> {
  const pending = await tx.subscriptionPayment.findFirst({
    where: {
      tenantId,
      status: 'PENDING',
      method: 'PIX_MP',
      ...(validAt ? { OR: [{ expiresAt: null }, { expiresAt: { gt: validAt } }] } : {}),
    },
    select: { id: true },
  });
  if (!pending) return null;
  const [cancelled] = await tx.subscriptionPayment.updateManyAndReturn({
    where: { id: pending.id, tenantId, status: 'PENDING' },
    data: { status: 'CANCELLED' },
    select: { providerPaymentId: true },
  });
  if (!cancelled) return null;
  await recordAudit(tx, {
    actorUserId: userId,
    action: 'subscription.pix_cancelled',
    entity: 'subscription_payment',
    entityId: pending.id,
    metadata: { reason },
  });
  return cancelled.providerPaymentId;
}

async function cancelPlatformPix(
  tenantId: string,
  providerPaymentId: string | null,
  deps: PlatformAdminDeps,
): Promise<void> {
  if (!providerPaymentId) return;
  const platform = deps.platform === undefined ? getPlatformMp() : deps.platform;
  try {
    await platform?.client.cancelPayment(platform.accessToken, providerPaymentId);
  } catch (error) {
    const code = error instanceof MpError ? error.code : 'UNEXPECTED';
    console.error(JSON.stringify({ event: 'subscription.pix_cancel_failed', tenantId, code }));
  }
}

/** Liga ou desliga o preço de fundador (−50%). Vale para a próxima cobrança gerada. */
export async function setFounderDiscount(
  headers: Headers,
  rawInput: unknown,
  deps: PlatformAdminDeps = {},
): Promise<{ on: boolean }> {
  const { userId } = await requirePlatformAdmin(headers);
  const input = founderInput.parse(rawInput);

  const toCancel = await withTenant(input.tenantId, async (tx) => {
    const locked = await tx.$queryRaw<
      { id: string }[]
    >`select id from tenant where id = ${input.tenantId}::uuid for update`;
    if (locked.length === 0) throw new NotFoundError();

    const subscription = await tx.subscription.findUnique({
      where: { tenantId: input.tenantId },
      select: { founderDiscount: true },
    });
    const changed = (subscription?.founderDiscount ?? false) !== input.on;
    await tx.subscription.upsert({
      where: { tenantId: input.tenantId },
      create: { tenantId: input.tenantId, founderDiscount: input.on },
      update: { founderDiscount: input.on },
    });
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'subscription.founder_changed',
      entity: 'subscription',
      entityId: input.tenantId,
      metadata: { on: input.on },
    });
    return changed
      ? cancelPendingPix(
          tx,
          input.tenantId,
          userId,
          'founder_changed',
          (deps.now ?? (() => new Date()))(),
        )
      : null;
  });
  await cancelPlatformPix(input.tenantId, toCancel, deps);
  return { on: input.on };
}

export class TrialAlreadyEndedByPaymentError extends Error {
  constructor() {
    super('Este hotel já tem período pago; não é possível estender o teste.');
    this.name = 'TrialAlreadyEndedByPaymentError';
  }
}

/**
 * Soma `days` (1..60) ao fim do teste e recalcula o status das datas (D8): um hotel restrito por
 * teste vencido pode voltar a `TRIAL`. Com período pago, recusa a extensão.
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
      select: { currentPeriodEnd: true },
    });

    if (subscription?.currentPeriodEnd) throw new TrialAlreadyEndedByPaymentError();

    const trialEndsAt = new Date(tenant.trialEndsAt.getTime() + input.days * DAY_MS);
    const status = subscriptionState(now, { trialEndsAt, currentPeriodEnd: null }, tenant.timezone);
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
      await recordAudit(tx, {
        actorUserId: userId,
        action: 'subscription.status_changed',
        entity: 'tenant',
        entityId: input.tenantId,
        metadata: { from: tenant.status, to: status },
      });
    }
    return { trialEndsAt, status };
  });
}
