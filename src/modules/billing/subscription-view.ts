/**
 * Leituras da página "Assinatura" (Fases 6A e 6B), com sessão. Tudo o que vai para o cliente é
 * dado simples (sem `Date`); o CPF/CNPJ nunca sai daqui: só o tipo e se existe um salvo. Nenhum
 * dado do cartão existe no banco; do preapproval só saem estado, plano, valor e datas.
 */
import { z } from 'zod';

import type {
  BillingDocumentType,
  CardSubscriptionStatus,
  SubscriptionPaymentMethod,
  TenantStatus,
} from '@/generated/prisma/enums';
import { can, type Role } from '@/server/auth/permissions';
import { ForbiddenError, NotFoundError } from '@/server/auth/errors';
import { requireMembership } from '@/server/auth/session';
import { db } from '@/server/db/client';
import { withTenant } from '@/server/db/tenant';

import { cardFrequency, pixBlockedByCard } from './card-rules';
import { syncCardSubscription } from './card-sync';
import { chargeAmount, PLANS, smallestPlanFor, type BillingCycle, type PlanKey } from './plans';
import { cardAvailable, getPlatformMp } from './platform-mp';
import { paidUntilOf, statusText } from './status-text';
import {
  cardNextChargeAt,
  syncSubscriptionPayment,
  type SubscriptionSyncDeps,
} from './subscription-sync';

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
  method: SubscriptionPaymentMethod;
  /** Só no cartão: `refunded`, `charged_back` ou `in_mediation` (o histórico diz "Estornado"). */
  reversalStatus: string | null;
  createdAt: string;
}

/**
 * O cartão recorrente vigente (6B), filtrado por papel: o Dono vê tudo; o Gerente vê estado, valor
 * e data, sem o link do checkout e sem ações. Um preapproval vigente cancelado conta como "sem
 * cartão" (status nulo): o hotel paga por Pix ou ativa de novo.
 */
export interface CardView {
  /** Ativação nova aceita (flag e plataforma). Sem ela, um cartão existente continua gerenciável. */
  available: boolean;
  status: CardSubscriptionStatus | null;
  /** Centavos. */
  amount: number | null;
  cycle: BillingCycle | null;
  plan: PlanKey | null;
  /**
   * ISO. O `start_date` antes da 1ª cobrança; depois, o `next_payment_date` do MP de hoje em diante
   * ou a recorrência seguinte à última cobrança aprovada (`cardNextChargeAt`), nunca uma data
   * passada. `null` em `retrying`. Não é o fim do período − 3 d: com Pix antecipado ou mês curto o
   * vencimento fica além da próxima cobrança.
   */
  nextChargeAt: string | null;
  /** A cobrança esperada passou sem aprovação: o MP está tentando de novo (recusa, `recycling`). */
  nextChargeRetrying: boolean;
  /** Só o Dono, só em `PENDING`: o checkout do MP para continuar. */
  initPoint: string | null;
  canManage: boolean;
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
  /** ISO do fim do teste ou do período pago (a confirmação do cancelamento do cartão diz a data). */
  paidUntil: string;
  /** Recepção: `null`. */
  card: CardView | null;
  /** Cartão `AUTHORIZED` e hotel em dia (`TRIAL`/`ACTIVE`): o "Gerar Pix" dá lugar ao aviso. */
  pixHidden: boolean;
  /** Cartão `AUTHORIZED` e hotel em atraso: o Pix volta com o aviso de não pagar duas vezes. */
  pixCardWarning: boolean;
  /** E-mail de login do Dono, para pré-preencher o e-mail da conta Mercado Pago. */
  loginEmail: string | null;
}

const HISTORY_LIMIT = 24;
const LATE_STATUSES: ReadonlySet<TenantStatus> = new Set(['PAST_DUE', 'RESTRICTED', 'SUSPENDED']);

function chargeView(row: {
  id: string;
  plan: PlanKey;
  billingCycle: BillingCycle;
  amount: number;
  method: SubscriptionPaymentMethod;
  status: ChargeStatus;
  reversalStatus: string | null;
  qrCode: string | null;
  qrCodeBase64: string | null;
  expiresAt: Date | null;
  createdAt: Date;
}): ChargeView {
  return {
    id: row.id,
    plan: row.plan,
    billingCycle: row.billingCycle,
    method: row.method,
    reversalStatus: row.reversalStatus,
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
  const { tenantId, role, userId } = await requireMembership(headers, tenantSlug);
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
          cardPreapproval: {
            select: {
              status: true,
              cardPlan: true,
              cardCycle: true,
              cardAmount: true,
              startDate: true,
              nextPaymentAt: true,
              initPoint: true,
              createdAt: true,
            },
          },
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
              method: true,
              status: true,
              reversalStatus: true,
              qrCode: true,
              qrCodeBase64: true,
              expiresAt: true,
              createdAt: true,
            },
          })
        : Promise.resolve([]),
    ]);
    // A última cobrança aprovada do cartão vigente: a próxima é a recorrência seguinte a ela.
    const card = subscription?.cardPreapproval;
    const lastCardCharge =
      card && card.status === 'AUTHORIZED'
        ? await tx.subscriptionPayment.findFirst({
            where: {
              tenantId,
              method: 'CARD_MP',
              status: 'APPROVED',
              approvedAt: { not: null },
              createdAt: { gte: card.createdAt },
            },
            orderBy: [{ approvedAt: 'desc' }, { id: 'desc' }],
            select: { approvedAt: true },
          })
        : null;
    return { tenant, subscription, activeRooms, payments, lastCardCharge };
  });
  const { tenant, subscription, activeRooms, payments, lastCardCharge } = data;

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

  const cardRow =
    subscription?.cardPreapproval && subscription.cardPreapproval.status !== 'CANCELLED'
      ? subscription.cardPreapproval
      : null;
  const cardAuthorized = cardRow?.status === 'AUTHORIZED';
  let nextChargeAt: Date | null = null;
  let nextChargeRetrying = false;
  if (cardRow?.status === 'PENDING') nextChargeAt = cardRow.startDate;
  if (cardAuthorized) {
    const next = cardNextChargeAt({
      anchor: cardRow.startDate,
      lastApprovedAt: lastCardCharge?.approvedAt ?? null,
      mpNextAt: cardRow.nextPaymentAt,
      now,
      timeZone: tenant.timezone,
      stepMonths: cardFrequency(cardRow.cardCycle),
    });
    nextChargeAt = next.at;
    nextChargeRetrying = next.retrying;
  }
  // Gerente vê o estado (leitura); Recepção não vê o cartão.
  const seesCard = canManage || role === 'manager';
  const card: CardView | null = seesCard
    ? {
        available: cardAvailable(),
        status: cardRow?.status ?? null,
        amount: cardRow?.cardAmount ?? null,
        cycle: cardRow?.cardCycle ?? null,
        plan: cardRow?.cardPlan ?? null,
        nextChargeAt: nextChargeAt?.toISOString() ?? null,
        nextChargeRetrying,
        initPoint: canManage && cardRow?.status === 'PENDING' ? cardRow.initPoint : null,
        canManage,
      }
    : null;
  const loginEmail = canManage
    ? ((await db.user.findUnique({ where: { id: userId }, select: { email: true } }))?.email ??
      null)
    : null;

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
    paidUntil: paidUntil.toISOString(),
    card,
    pixHidden: pixBlockedByCard(cardRow?.status, tenant.status),
    pixCardWarning: cardAuthorized && LATE_STATUSES.has(tenant.status),
    loginEmail,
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

/**
 * Na volta do checkout do MP (`?cartao=retorno`): reconsulta o preapproval vigente e devolve o
 * estado gravado. Só o Dono. Sem preapproval vigente, `null`.
 */
export async function syncCurrentCardSubscription(
  headers: Headers,
  tenantSlug: string,
  deps: SubscriptionSyncDeps = {},
): Promise<{ status: CardSubscriptionStatus | null }> {
  const { tenantId } = await requireMembership(headers, tenantSlug, 'billing.manage');
  const read = () =>
    withTenant(tenantId, async (tx) => {
      const subscription = await tx.subscription.findUnique({
        where: { tenantId },
        select: { cardPreapproval: { select: { preapprovalId: true, status: true } } },
      });
      return subscription?.cardPreapproval ?? null;
    });
  const current = await read();
  if (!current) return { status: null };
  if (current.status !== 'CANCELLED') {
    await syncCardSubscription(tenantId, current.preapprovalId, deps);
  }
  return { status: (await read())?.status ?? current.status };
}
