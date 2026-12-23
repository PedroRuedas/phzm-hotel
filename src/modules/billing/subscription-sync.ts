/**
 * Aprovação e sincronização das cobranças da assinatura (Fase 6A), sem sessão: usadas pelo
 * webhook da plataforma, pela varredura do worker e pela confirmação manual do administrador.
 * Fica fora de `subscription.ts` para o worker não importar a sessão/auth.
 *
 * Regras de confiança, como no Pix do hóspede (`payments/sync.ts`):
 * - o status vem só do `GET /v1/payments/{id}` com o token da plataforma, feito FORA da transação;
 * - o `external_reference` tem de ser o id da cobrança local e o valor tem de bater; senão nada é
 *   aprovado e fica um audit de alerta (`metadata.alert = true`).
 */
import type {
  BillingCycle,
  PlanKey,
  SubscriptionPaymentStatus,
  TenantStatus,
} from '@/generated/prisma/enums';
import { zoneOffsetMs } from '@/lib/dates';
import { recordAudit } from '@/modules/audit/audit';
import { MpError, type MpPayment } from '@/modules/payments/mp/client';
import type { OwnerQuery } from '@/server/db/owner';
import { withTenant, type TenantTx } from '@/server/db/tenant';

import { CARD_LEAD_DAYS, cardFrequency } from './card-rules';
import { enqueueBillingNotification, paidKey } from './notifications';
import { getPlatformMp, type PlatformMp } from './platform-mp';
import { paidUntilFrom, subscriptionState } from './state';
import { recordStatusChange } from './status-change';

export type SubscriptionSyncDeps = {
  now?: () => Date;
  /** Só para testes: cliente e token da plataforma (`null` = sem plataforma). */
  platform?: PlatformMp | null;
};

export type SubscriptionSyncOutcome = 'APPROVED' | 'ALREADY' | 'CLOSED' | 'NOOP' | 'IGNORED';

/** Por quanto tempo depois do vencimento uma cobrança ainda é conferida no MP. */
export const SUBSCRIPTION_SWEEP_WINDOW_MS = 24 * 60 * 60 * 1000;
const SWEEP_BATCH = 200;

/** Soma meses civis no fuso indicado, limitando o dia ao fim do mês destino. */
export function addCalendarMonths(date: Date, months: number, timeZone = 'UTC'): Date {
  const instant = date.getTime();
  // Representa o relógio local em UTC para a aritmética de calendário.
  const wall = new Date(instant + zoneOffsetMs(timeZone, instant));
  const y = wall.getUTCFullYear();
  const m = wall.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const day = Math.min(wall.getUTCDate(), lastDay);
  wall.setUTCDate(1);
  wall.setUTCFullYear(y, m, day);
  return wallToInstant(wall.getTime(), timeZone);
}

/**
 * O instante do relógio local `target` (representado em UTC) no fuso indicado. Confere os offsets
 * antes e depois do destino, inclusive nas transições de horário de verão. Horário repetido: usa
 * a primeira ocorrência. Horário inexistente: prefere avançar pelo salto do fuso, preservando o
 * dia civil quando possível.
 */
function wallToInstant(target: number, timeZone: string): Date {
  const dayMs = 24 * 60 * 60 * 1000;
  const candidates = [target - dayMs, target + dayMs]
    .map((sample) => target - zoneOffsetMs(timeZone, sample))
    .sort((a, b) => a - b);
  const exact = candidates.find(
    (candidate) => candidate + zoneOffsetMs(timeZone, candidate) === target,
  );
  if (exact !== undefined) return new Date(exact);

  const sameDay = candidates.reverse().find((candidate) => {
    const local = candidate + zoneOffsetMs(timeZone, candidate);
    return Math.floor(local / dayMs) === Math.floor(target / dayMs);
  });
  return new Date(sameDay ?? candidates[0]!);
}

/** Soma dias civis no fuso indicado, mantendo a hora local. */
function addLocalDays(date: Date, days: number, timeZone: string): Date {
  const instant = date.getTime();
  const wall = instant + zoneOffsetMs(timeZone, instant);
  return wallToInstant(wall + days * 24 * 60 * 60 * 1000, timeZone);
}

/** Ano e mês locais como um número de meses, para contar meses entre duas datas. */
function localMonthIndex(date: Date, timeZone: string): number {
  const wall = new Date(date.getTime() + zoneOffsetMs(timeZone, date.getTime()));
  return wall.getUTCFullYear() * 12 + wall.getUTCMonth();
}

/** Dia civil no fuso indicado, como número de dias: compara datas sem a hora. */
function localDayIndex(date: Date, timeZone: string): number {
  const instant = date.getTime();
  return Math.floor((instant + zoneOffsetMs(timeZone, instant)) / (24 * 60 * 60 * 1000));
}

/**
 * Fim do período pago por uma cobrança do cartão (spec 6B §5.1, `start_date`). O MP repete a cada
 * `stepMonths` (1 no mensal, 12 no anual) o dia do `start_date` do preapproval, limitado ao
 * tamanho do mês; o período tem de acabar `CARD_LEAD_DAYS` dias depois de uma cobrança, para a
 * seguinte cair antes do vencimento. Somar meses ao fim já ajustado não garante isso (31/01 →
 * 28/02 → 28/03: a cobrança do dia 28 cai no próprio vencimento a partir de março), então o fim
 * é ancorado no `start_date`: o primeiro "dia da recorrência + 3 dias" que não fica antes de
 * `naturalEnd − 3 dias` (dias civis), sendo `naturalEnd` o fim pelo calendário.
 *
 * Uma cobrança nunca paga menos que um ciclo menos a folga. Quando o início não está alinhado com
 * a recorrência (um Pix pago no atraso, num dia qualquer, empurrou o vencimento), o fim vai até a
 * recorrência seguinte: uma vez, até quase um ciclo a mais, e daí em diante alinhado de novo. O
 * candidato mais próximo de `naturalEnd` daria 16 dias por uma mensalidade (cobra dia 28, Pix
 * pago dia 15: de 15/05 a 31/05). Ancorado no `start_date`, o erro não acumula: 12 cobranças
 * alinhadas pagam 12 meses. Contas no fuso do hotel, como `addCalendarMonths`.
 */
export function cardAnchoredPeriodEnd(
  naturalEnd: Date,
  anchor: Date,
  timeZone: string,
  stepMonths = 1,
): Date {
  const floor = localDayIndex(addLocalDays(naturalEnd, -CARD_LEAD_DAYS, timeZone), timeZone);
  const months = localMonthIndex(naturalEnd, timeZone) - localMonthIndex(anchor, timeZone);
  // Do ciclo antes do mês de `naturalEnd` em diante: o do mês seguinte já passa do piso.
  for (let k = Math.floor(months / stepMonths) - 1; ; k += 1) {
    const candidate = addLocalDays(
      addCalendarMonths(anchor, k * stepMonths, timeZone),
      CARD_LEAD_DAYS,
      timeZone,
    );
    if (localDayIndex(candidate, timeZone) >= floor) return candidate;
  }
}

/**
 * Início do ciclo que uma cobrança do cartão paga, para `cardAnchoredPeriodEnd`. Normalmente é o
 * próprio `periodStart` (o vencimento, ou um Pix pago que o empurrou). Com o hotel atrasado
 * (`periodStart` = agora, depois do vencimento), depende de quando a cobrança foi agendada:
 * - nenhuma recorrência entre o vencimento e agora: é a renovação agendada antes do vencimento,
 *   que o MP retentou (`recycling`) e passou depois. Paga o ciclo que começou no vencimento:
 *   cobre os dias de atraso e termina 3 dias depois da recorrência seguinte, sem um mês de graça;
 * - já houve recorrência depois do vencimento (preapproval criado no atraso com "agora + 10 min",
 *   ou retomado meses depois): o ciclo começa agora.
 */
export function cardCycleStart(opts: {
  periodStart: Date;
  paidUntil: Date;
  anchor: Date;
  now: Date;
  timeZone: string;
  stepMonths: number;
}): Date {
  const { periodStart, paidUntil, anchor, now, timeZone, stepMonths } = opts;
  if (paidUntil.getTime() >= periodStart.getTime()) return periodStart;
  // A primeira recorrência do MP (o `start_date` e as repetições dele) depois do vencimento.
  const months = localMonthIndex(paidUntil, timeZone) - localMonthIndex(anchor, timeZone);
  let k = Math.max(0, Math.floor(months / stepMonths) - 1);
  let next = addCalendarMonths(anchor, k * stepMonths, timeZone);
  while (next.getTime() <= paidUntil.getTime()) {
    k += 1;
    next = addCalendarMonths(anchor, k * stepMonths, timeZone);
  }
  return next.getTime() <= now.getTime() ? periodStart : paidUntil;
}

/**
 * Encerra um `PENDING` local (o Pix no MP é cancelado fora da transação, por quem chama). Mora
 * aqui, sem sessão, porque o cartão (`card-sync.ts`, usado pelo worker) também encerra o Pix.
 */
export async function cancelPending(
  tx: TenantTx,
  tenantId: string,
  paymentId: string,
  reason: string,
): Promise<boolean> {
  const { count } = await tx.subscriptionPayment.updateMany({
    where: { id: paymentId, tenantId, status: 'PENDING' },
    data: { status: 'CANCELLED' },
  });
  if (count > 0) {
    await recordAudit(tx, {
      actorUserId: null,
      action: 'subscription.pix_cancelled',
      entity: 'subscription_payment',
      entityId: paymentId,
      metadata: { reason },
    });
  }
  return count > 0;
}

function later(a: Date, b: Date): Date {
  return a.getTime() >= b.getTime() ? a : b;
}

export type CreditablePayment = {
  id: string;
  plan: PlanKey;
  billingCycle: BillingCycle;
  /** Centavos. */
  amount: number;
  createdAt: Date;
};

export type CreditResult = {
  periodStart: Date;
  periodEnd: Date;
  status: TenantStatus;
  /** `false` quando há cobrança mais nova (`PENDING` ou `APPROVED`): o plano não regride. */
  planApplied: boolean;
};

/**
 * Credita o período de uma cobrança paga (spec §5.1), na transação do chamador, que já travou o
 * hotel. Usado pelo Pix, pela confirmação manual e pelo cartão. Não lê nem muda o `status` da
 * linha da cobrança: quem chama decide se ela conta (`approveSubscriptionPayment` marca
 * `APPROVED`; o cartão insere a linha já `APPROVED`).
 *
 * Período: no `TRIAL` começa no maior entre `now` e o fim do teste (D7); nos outros estados, no
 * maior entre `now` e o fim do período pago. Termina 1 mês ou 1 ano depois, no calendário; no
 * cartão (`opts.cardAnchor` = `start_date` do preapproval), no fim ancorado no dia em que o MP
 * cobra (`cardAnchoredPeriodEnd`). Plano
 * e ciclo só são gravados quando não há cobrança mais nova: pagar um QR antigo não faz o plano
 * regredir. Grava o `PAYMENT_CONFIRMED` na outbox e, se o status mudou, `recordStatusChange`.
 */
export async function creditSubscriptionPeriod(
  tx: TenantTx,
  tenantId: string,
  payment: CreditablePayment,
  now: Date,
  opts: { cardAnchor?: Date } = {},
): Promise<CreditResult> {
  const tenant = await tx.tenant.findUniqueOrThrow({
    where: { id: tenantId },
    select: { status: true, trialEndsAt: true, timezone: true },
  });
  const subscription = await tx.subscription.findUnique({
    where: { tenantId },
    select: { currentPeriodEnd: true },
  });
  const newer = await tx.subscriptionPayment.findFirst({
    where: {
      tenantId,
      id: { not: payment.id },
      status: { in: ['PENDING', 'APPROVED'] },
      createdAt: { gt: payment.createdAt },
    },
    select: { id: true },
  });
  const { plan, billingCycle } = payment;

  const periodStart =
    tenant.status === 'TRIAL'
      ? later(now, tenant.trialEndsAt)
      : later(now, subscription?.currentPeriodEnd ?? now);
  const cycleMonths = billingCycle === 'YEARLY' ? 12 : 1;
  // Cartão: o fim acompanha o dia em que o MP cobra. Pix e confirmação manual: pelo calendário.
  let periodEnd: Date;
  if (opts.cardAnchor) {
    const stepMonths = cardFrequency(billingCycle);
    const cycleStart = cardCycleStart({
      periodStart,
      paidUntil: paidUntilFrom({
        trialEndsAt: tenant.trialEndsAt,
        currentPeriodEnd: subscription?.currentPeriodEnd ?? null,
      }),
      anchor: opts.cardAnchor,
      now,
      timeZone: tenant.timezone,
      stepMonths,
    });
    periodEnd = cardAnchoredPeriodEnd(
      addCalendarMonths(cycleStart, cycleMonths, tenant.timezone),
      opts.cardAnchor,
      tenant.timezone,
      stepMonths,
    );
  } else {
    periodEnd = addCalendarMonths(periodStart, cycleMonths, tenant.timezone);
  }

  await tx.subscriptionPayment.updateMany({
    where: { id: payment.id, tenantId },
    data: { periodStart, periodEnd },
  });
  await tx.subscription.upsert({
    where: { tenantId },
    create: { tenantId, plan, billingCycle, currentPeriodEnd: periodEnd },
    update: newer
      ? { currentPeriodEnd: periodEnd }
      : { plan, billingCycle, currentPeriodEnd: periodEnd },
  });
  const status = subscriptionState(
    now,
    { trialEndsAt: tenant.trialEndsAt, currentPeriodEnd: periodEnd },
    tenant.timezone,
  );
  await tx.tenant.updateMany({ where: { id: tenantId }, data: { status } });
  await recordAudit(tx, {
    actorUserId: null,
    action: 'subscription.paid',
    entity: 'subscription_payment',
    entityId: payment.id,
    metadata: { plan, billingCycle, amount: payment.amount },
  });
  await enqueueBillingNotification(tx, tenantId, 'PAYMENT_CONFIRMED', paidKey(payment.id), {
    amount: payment.amount,
    periodEnd: periodEnd.toISOString(),
    plan,
  });
  if (status !== tenant.status) {
    await recordStatusChange(tx, tenantId, {
      from: tenant.status,
      to: status,
      paidUntil: periodEnd,
      actorUserId: null,
    });
  }
  return { periodStart, periodEnd, status, planApplied: !newer };
}

/**
 * Aprova a cobrança na transação do chamador. Idempotente: trava o hotel (como a criação da
 * cobrança, para duas aprovações do mesmo hotel se enfileirarem e cada uma somar o seu período)
 * e depois a linha; já `APPROVED`, devolve `'ALREADY'` sem mexer no período. Senão marca
 * `APPROVED` e credita com `creditSubscriptionPeriod`.
 *
 * Uma cobrança encerrada aqui (`EXPIRED`, `CANCELLED`) que o MP diz paga também é aprovada: o
 * dinheiro entrou, então os dias são creditados, com o alerta `subscription.late_payment` para
 * o administrador decidir o estorno.
 */
export async function approveSubscriptionPayment(
  tx: TenantTx,
  tenantId: string,
  paymentId: string,
  now: Date,
): Promise<'APPROVED' | 'ALREADY'> {
  const locked = await tx.$queryRaw<{ status: TenantStatus }[]>`
    select status::text as status from tenant where id = ${tenantId}::uuid for update`;
  const statusBefore = locked[0]?.status;
  const rows = await tx.$queryRaw<
    {
      status: SubscriptionPaymentStatus;
      plan: PlanKey;
      billing_cycle: BillingCycle;
      amount: number;
      created_at: Date;
    }[]
  >`select status::text as status, plan::text as plan, billing_cycle::text as billing_cycle,
           amount, created_at
      from subscription_payment
     where id = ${paymentId}::uuid and tenant_id = ${tenantId}::uuid
       for update`;
  const payment = rows[0];
  if (!payment) throw new Error('Cobrança da assinatura não encontrada.');
  if (payment.status === 'APPROVED') return 'ALREADY';
  const late = payment.status === 'CANCELLED' || payment.status === 'EXPIRED';

  await tx.subscriptionPayment.updateMany({
    where: { id: paymentId, tenantId },
    data: { status: 'APPROVED', approvedAt: now },
  });
  const { planApplied } = await creditSubscriptionPeriod(
    tx,
    tenantId,
    {
      id: paymentId,
      plan: payment.plan,
      billingCycle: payment.billing_cycle,
      amount: payment.amount,
      createdAt: payment.created_at,
    },
    now,
  );
  if (late) {
    // Pix já encerrado aqui e pago assim mesmo: os dias valem, o administrador decide o estorno.
    console.error(
      JSON.stringify({
        event: 'subscription.late_payment',
        tenantId,
        subscriptionPaymentId: paymentId,
      }),
    );
    await recordAudit(tx, {
      actorUserId: null,
      action: 'subscription.late_payment',
      entity: 'subscription_payment',
      entityId: paymentId,
      metadata: {
        alert: true,
        previousStatus: payment.status,
        plan: payment.plan,
        billingCycle: payment.billing_cycle,
        amount: payment.amount,
        planApplied,
      },
    });
  }
  await flagPossibleDoubleCharge(tx, tenantId, paymentId, statusBefore);
  return 'APPROVED';
}

const OVERDUE: ReadonlySet<TenantStatus> = new Set(['PAST_DUE', 'RESTRICTED', 'SUSPENDED']);

/**
 * Pix ou confirmação manual aprovado com o cartão `AUTHORIZED` (spec 6B §5.1): se o hotel estava
 * em atraso, ou se a última notícia do cartão é uma cobrança recusada/em `recycling` (audit
 * `subscription.card_payment_failed` mais novo que a última linha `CARD_MP` aprovada), o MP ainda
 * pode cobrar o cartão. Fica o alerta `subscription.double_charge_possible` para o admin decidir o
 * estorno. Sem chamar o MP: estamos dentro da transação.
 */
async function flagPossibleDoubleCharge(
  tx: TenantTx,
  tenantId: string,
  paymentId: string,
  statusBefore: TenantStatus | undefined,
): Promise<void> {
  const subscription = await tx.subscription.findUnique({
    where: { tenantId },
    select: { cardPreapproval: { select: { id: true, status: true } } },
  });
  const card = subscription?.cardPreapproval;
  if (card?.status !== 'AUTHORIZED') return;

  let reason: 'overdue' | 'card_failed' | null = null;
  if (statusBefore && OVERDUE.has(statusBefore)) {
    reason = 'overdue';
  } else {
    const lastCard = await tx.subscriptionPayment.findFirst({
      where: { tenantId, method: 'CARD_MP', status: 'APPROVED' },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    const failed = await tx.auditLog.findFirst({
      where: {
        action: 'subscription.card_payment_failed',
        entityId: card.id,
        ...(lastCard ? { createdAt: { gt: lastCard.createdAt } } : {}),
      },
      select: { id: true },
    });
    if (failed) reason = 'card_failed';
  }
  if (!reason) return;
  await alert(tx, 'subscription.double_charge_possible', paymentId, {
    reason,
    tenantStatus: statusBefore ?? null,
    cardPreapprovalId: card.id,
  });
}

async function alert(
  tx: TenantTx,
  action: string,
  paymentId: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  console.error(JSON.stringify({ event: action, subscriptionPaymentId: paymentId }));
  await recordAudit(tx, {
    actorUserId: null,
    action,
    entity: 'subscription_payment',
    entityId: paymentId,
    metadata: { alert: true, ...metadata },
  });
}

/**
 * Reconsulta a cobrança no MP da plataforma e aplica: aprovada → `approveSubscriptionPayment`;
 * vencida (`cancelled`) ou recusada → `EXPIRED`/`CANCELLED`, se ainda `PENDING`. Sem
 * plataforma, cobrança desconhecida neste hotel ou desconhecida no MP → `'IGNORED'`. MP fora do
 * ar relança (quem chama tenta de novo).
 */
export async function syncSubscriptionPayment(
  tenantId: string,
  paymentId: string,
  deps: SubscriptionSyncDeps = {},
): Promise<SubscriptionSyncOutcome> {
  const clock = deps.now ?? (() => new Date());
  const platform = deps.platform === undefined ? getPlatformMp() : deps.platform;
  if (!platform) return 'IGNORED';

  const local = await withTenant(tenantId, (tx) =>
    tx.subscriptionPayment.findFirst({
      where: { id: paymentId, tenantId, method: 'PIX_MP', providerPaymentId: { not: null } },
      select: { providerPaymentId: true },
    }),
  );
  if (!local?.providerPaymentId) return 'IGNORED';

  // HTTP fora de transação.
  let remote: MpPayment;
  try {
    remote = await platform.client.getPayment(platform.accessToken, local.providerPaymentId);
  } catch (error) {
    if (error instanceof MpError && error.code === 'NOT_FOUND') return 'IGNORED';
    throw error;
  }

  return withTenant(tenantId, async (tx): Promise<SubscriptionSyncOutcome> => {
    const payment = await tx.subscriptionPayment.findFirst({
      where: { id: paymentId, tenantId },
      select: { id: true, status: true, amount: true },
    });
    if (!payment) return 'IGNORED';

    if (remote.externalReference !== payment.id) {
      if (remote.status === 'approved' && payment.status !== 'APPROVED') {
        await alert(tx, 'subscription.reference_mismatch', payment.id, {
          providerStatus: remote.status,
        });
      }
      return 'IGNORED';
    }

    switch (remote.status) {
      case 'approved': {
        if (payment.status === 'APPROVED') return 'ALREADY';
        if (remote.amountCents !== payment.amount) {
          await alert(tx, 'subscription.amount_mismatch', payment.id, {
            expected: payment.amount,
            received: remote.amountCents,
          });
          return 'IGNORED';
        }
        return approveSubscriptionPayment(tx, tenantId, payment.id, clock());
      }
      case 'cancelled':
      case 'rejected': {
        const target = remote.status === 'cancelled' ? 'EXPIRED' : 'CANCELLED';
        const { count } = await tx.subscriptionPayment.updateMany({
          where: { id: payment.id, tenantId, status: 'PENDING' },
          data: { status: target },
        });
        if (count === 0) return 'NOOP';
        await recordAudit(tx, {
          actorUserId: null,
          action: target === 'EXPIRED' ? 'subscription.pix_expired' : 'subscription.pix_rejected',
          entity: 'subscription_payment',
          entityId: payment.id,
          metadata: { providerStatus: remote.status },
        });
        return 'CLOSED';
      }
      default:
        return 'NOOP';
    }
  });
}

export type SubscriptionSweepResult = { synced: number; failed: number };

/**
 * Varredura das cobranças do Pix da plataforma, até 24 h depois do vencimento (webhook perdido,
 * ou o MP não alcança a URL). Confere as `PENDING` e também as `CANCELLED` com id do MP: Pix
 * encerrado aqui (troca de plano, confirmação manual, vencido trocado por outro) cujo
 * cancelamento no MP pode ter falhado, e que o MP ainda aceita até o vencimento. Pago lá, a
 * sincronização credita os dias com o alerta `subscription.late_payment`; senão, nada muda. A
 * janela limita a reconsulta: passadas 24 h do vencimento, a linha sai da varredura.
 * A conexão owner só lista hotel e id; a sincronização de cada uma roda em `withTenant`. Um
 * erro não para as outras.
 */
export async function sweepSubscriptionPayments(
  ownerDb: OwnerQuery,
  deps: SubscriptionSyncDeps = {},
): Promise<SubscriptionSweepResult> {
  const now = (deps.now ?? (() => new Date()))();
  const { rows } = await ownerDb.query<{ tenant_id: string; id: string }>(
    `select tenant_id::text as tenant_id, id::text as id from subscription_payment
      where status in ('PENDING', 'CANCELLED') and method = 'PIX_MP' and provider_payment_id is not null
        and expires_at > $1
      order by expires_at, id
      limit ${SWEEP_BATCH}`,
    [new Date(now.getTime() - SUBSCRIPTION_SWEEP_WINDOW_MS)],
  );
  const result: SubscriptionSweepResult = { synced: 0, failed: 0 };
  for (const row of rows) {
    try {
      await syncSubscriptionPayment(row.tenant_id, row.id, deps);
      result.synced += 1;
    } catch (error) {
      result.failed += 1;
      const code = error instanceof MpError ? error.code : 'UNEXPECTED';
      console.error(
        JSON.stringify({ event: 'subscription.sweep_failed', tenantId: row.tenant_id, code }),
      );
    }
  }
  return result;
}
