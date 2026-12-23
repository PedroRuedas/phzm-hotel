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
import type { SubscriptionPaymentStatus } from '@/generated/prisma/enums';
import { zoneOffsetMs } from '@/lib/dates';
import { recordAudit } from '@/modules/audit/audit';
import { MpError, type MpPayment } from '@/modules/payments/mp/client';
import type { OwnerQuery } from '@/server/db/owner';
import { withTenant, type TenantTx } from '@/server/db/tenant';

import { getPlatformMp, type PlatformMp } from './platform-mp';
import { subscriptionState } from './state';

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

  // Confere os offsets antes e depois do destino, inclusive nas transições de horário de verão.
  // Horário repetido: usa a primeira ocorrência. Horário inexistente: prefere avançar
  // pelo salto do fuso, preservando o dia civil quando possível.
  const target = wall.getTime();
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

function later(a: Date, b: Date): Date {
  return a.getTime() >= b.getTime() ? a : b;
}

/**
 * Aprova a cobrança na transação do chamador. Idempotente: trava o hotel (como a criação da
 * cobrança, para duas aprovações do mesmo hotel se enfileirarem e cada uma somar o seu período)
 * e depois a linha; já `APPROVED`, devolve `'ALREADY'` sem mexer no período.
 *
 * Uma cobrança encerrada aqui (`EXPIRED`, `CANCELLED`) que o MP diz paga também é aprovada: o
 * dinheiro entrou, então os dias são creditados, com o alerta `subscription.late_payment` para
 * o administrador decidir o estorno. Plano e ciclo só são gravados quando não há cobrança mais
 * nova (`PENDING` ou `APPROVED`): pagar um QR antigo não faz o plano regredir.
 *
 * Período: no `TRIAL` começa no maior entre `now` e o fim do teste (D7); nos outros estados, no
 * maior entre `now` e o fim do período pago. Termina 1 mês ou 1 ano depois, no calendário.
 */
export async function approveSubscriptionPayment(
  tx: TenantTx,
  tenantId: string,
  paymentId: string,
  now: Date,
): Promise<'APPROVED' | 'ALREADY'> {
  await tx.$queryRaw`select id from tenant where id = ${tenantId}::uuid for update`;
  const rows = await tx.$queryRaw<
    {
      status: SubscriptionPaymentStatus;
      plan: string;
      billing_cycle: string;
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
      id: { not: paymentId },
      status: { in: ['PENDING', 'APPROVED'] },
      createdAt: { gt: payment.created_at },
    },
    select: { id: true },
  });
  const plan = payment.plan as 'ESSENCIAL' | 'POUSADA' | 'HOTEL';
  const billingCycle = payment.billing_cycle as 'MONTHLY' | 'YEARLY';

  const periodStart =
    tenant.status === 'TRIAL'
      ? later(now, tenant.trialEndsAt)
      : later(now, subscription?.currentPeriodEnd ?? now);
  const periodEnd = addCalendarMonths(
    periodStart,
    billingCycle === 'YEARLY' ? 12 : 1,
    tenant.timezone,
  );

  await tx.subscriptionPayment.updateMany({
    where: { id: paymentId, tenantId },
    data: { status: 'APPROVED', approvedAt: now, periodStart, periodEnd },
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
    entityId: paymentId,
    metadata: { plan, billingCycle, amount: payment.amount },
  });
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
        plan,
        billingCycle,
        amount: payment.amount,
        planApplied: !newer,
      },
    });
  }
  if (status !== tenant.status) {
    await recordAudit(tx, {
      actorUserId: null,
      action: 'subscription.status_changed',
      entity: 'tenant',
      entityId: tenantId,
      metadata: { from: tenant.status, to: status },
    });
  }
  return 'APPROVED';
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
