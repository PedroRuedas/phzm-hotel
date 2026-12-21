/**
 * Leituras da página "Assinatura" (Fase 6A), com sessão. Tudo o que vai para o cliente é dado
 * simples (sem `Date`); o CPF/CNPJ nunca sai daqui: só o tipo e se existe um salvo.
 */
import { z } from 'zod';

import type { BillingDocumentType, TenantStatus } from '@/generated/prisma/enums';
import { can, type Role } from '@/server/auth/permissions';
import { ForbiddenError, NotFoundError } from '@/server/auth/errors';
import { requireMembership } from '@/server/auth/session';
import { withTenant } from '@/server/db/tenant';

import { chargeAmount, PLANS, smallestPlanFor, type BillingCycle, type PlanKey } from './plans';
import { getPlatformMp } from './platform-mp';
import { paidUntilOf, statusText } from './status-text';
import { syncSubscriptionPayment, type SubscriptionSyncDeps } from './subscription-sync';

const PLAN_KEYS: readonly PlanKey[] = ['ESSENCIAL', 'POUSADA', 'HOTEL'];

export type ChargeStatus = 'PENDING' | 'APPROVED' | 'EXPIRED' | 'CANCELLED';

/** O Pix de uma cobrança, como o cliente o recebe (datas em ISO). */
export interface PixChargeView {
  id: string;
  amount: number;
  status: ChargeStatus;
  qrCode: string | null;
  qrCodeBase64: string | null;
  expiresAt: string | null;
}

export interface ChargeView extends PixChargeView {
  plan: PlanKey;
  billingCycle: BillingCycle;
  createdAt: string;
}

export interface PlanOption {
  key: PlanKey;
  label: string;
  rooms: number;
  /** Centavos, já com o desconto de fundador. */
  monthly: number;
  yearly: number;
}

export interface SubscriptionView {
  role: Role;
  /** Só o Dono (`billing.manage`) gera Pix e vê planos e histórico. */
  canManage: boolean;
  tenantStatus: TenantStatus;
  /** Fuso do hotel, para as datas do histórico. */
  timezone: string;
  statusText: string;
  plan: PlanKey;
  billingCycle: BillingCycle;
  activeRooms: number;
  recommendedPlan: PlanKey;
  founderDiscount: boolean;
  hasDocument: boolean;
  documentType: BillingDocumentType | null;
  /** `automatic`: Pix pelo MP da plataforma. `manual`: chave Pix e comprovante. */
  mode: 'automatic' | 'manual';
  manual: { pixKey: string | null; contact: string | null } | null;
  plans: PlanOption[] | null;
  pending: ChargeView | null;
  history: ChargeView[];
}

const HISTORY_LIMIT = 24;

function chargeView(row: {
  id: string;
  plan: PlanKey;
  billingCycle: BillingCycle;
  amount: number;
  status: ChargeStatus;
  qrCode: string | null;
  qrCodeBase64: string | null;
  expiresAt: Date | null;
  createdAt: Date;
}): ChargeView {
  return {
    id: row.id,
    plan: row.plan,
    billingCycle: row.billingCycle,
    amount: row.amount,
    status: row.status,
    qrCode: row.qrCode,
    qrCodeBase64: row.qrCodeBase64,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

/** Tudo o que a página precisa. Limpeza recebe `ForbiddenError` (a página vira 403). */
export async function getSubscriptionView(
  headers: Headers,
  tenantSlug: string,
  deps: { now?: () => Date } = {},
): Promise<SubscriptionView> {
  const { tenantId, role } = await requireMembership(headers, tenantSlug);
  if (role === 'housekeeping') throw new ForbiddenError();
  const canManage = can(role, 'billing.manage');
  const now = (deps.now ?? (() => new Date()))();

  const data = await withTenant(tenantId, async (tx) => {
    const [tenant, subscription, activeRooms, payments] = await Promise.all([
      tx.tenant.findUniqueOrThrow({
        where: { id: tenantId },
        select: { status: true, trialEndsAt: true, timezone: true },
      }),
      tx.subscription.findUnique({
        where: { tenantId },
        select: {
          plan: true,
          billingCycle: true,
          currentPeriodEnd: true,
          founderDiscount: true,
          billingDocumentEnc: true,
          billingDocumentType: true,
        },
      }),
      tx.room.count({ where: { tenantId, active: true } }),
      canManage
        ? tx.subscriptionPayment.findMany({
            where: { tenantId },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: HISTORY_LIMIT,
            select: {
              id: true,
              plan: true,
              billingCycle: true,
              amount: true,
              status: true,
              qrCode: true,
              qrCodeBase64: true,
              expiresAt: true,
              createdAt: true,
            },
          })
        : Promise.resolve([]),
    ]);
    return { tenant, subscription, activeRooms, payments };
  });
  const { tenant, subscription, activeRooms, payments } = data;
  if (!tenant) throw new NotFoundError();

  const paidUntil = paidUntilOf(
    tenant.status,
    tenant.trialEndsAt,
    subscription?.currentPeriodEnd ?? null,
  );
  const founder = subscription?.founderDiscount ?? false;
  const history = payments.map(chargeView);
  const open = history.find(
    (p) =>
      p.status === 'PENDING' &&
      p.qrCode &&
      (!p.expiresAt || new Date(p.expiresAt).getTime() > now.getTime()),
  );
  const mode = getPlatformMp() ? 'automatic' : 'manual';

  return {
    role,
    canManage,
    tenantStatus: tenant.status,
    timezone: tenant.timezone,
    statusText: statusText(tenant.status, paidUntil, tenant.timezone),
    plan: subscription?.plan ?? 'POUSADA',
    billingCycle: subscription?.billingCycle ?? 'MONTHLY',
    activeRooms,
    recommendedPlan: smallestPlanFor(activeRooms),
    founderDiscount: founder,
    hasDocument: Boolean(subscription?.billingDocumentEnc),
    documentType: subscription?.billingDocumentType ?? null,
    mode,
    manual:
      canManage && mode === 'manual'
        ? {
            pixKey: process.env.PLATFORM_PIX_KEY?.trim() || null,
            contact: process.env.PLATFORM_CONTACT?.trim() || null,
          }
        : null,
    plans: canManage
      ? PLAN_KEYS.map((key) => ({
          key,
          label: PLANS[key].label,
          rooms: PLANS[key].rooms,
          monthly: chargeAmount(key, 'MONTHLY', founder),
          yearly: chargeAmount(key, 'YEARLY', founder),
        }))
      : null,
    pending: open ?? null,
    history,
  };
}

const paymentIdInput = z.uuid();

/**
 * Status da cobrança da assinatura; se ainda `PENDING`, reconsulta o MP da plataforma antes de
 * responder (o cliente pergunta a cada 5 s). Só o Dono; cobrança de outro hotel é "não encontrada".
 */
export async function getSubscriptionChargeStatus(
  headers: Headers,
  tenantSlug: string,
  paymentId: unknown,
  deps: SubscriptionSyncDeps = {},
): Promise<{ status: ChargeStatus }> {
  const { tenantId } = await requireMembership(headers, tenantSlug, 'billing.manage', {
    allowWhenSuspended: true,
  });
  const id = paymentIdInput.safeParse(paymentId);
  if (!id.success) throw new NotFoundError();

  const read = () =>
    withTenant(tenantId, (tx) =>
      tx.subscriptionPayment.findFirst({
        where: { id: id.data, tenantId },
        select: { status: true },
      }),
    );
  let row = await read();
  if (!row) throw new NotFoundError();
  if (row.status === 'PENDING') {
    await syncSubscriptionPayment(tenantId, id.data, deps);
    row = (await read()) ?? row;
  }
  return { status: row.status };
}
