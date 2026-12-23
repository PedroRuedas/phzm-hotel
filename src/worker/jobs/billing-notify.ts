import { z } from 'zod';

import { getEnv } from '@/env';
import {
  PlanKey,
  type BillingNotificationKind,
  type CardSubscriptionStatus,
  type TenantStatus,
} from '@/generated/prisma/enums';
import { recordAudit } from '@/modules/audit/audit';
import { buildBillingEmail } from '@/modules/billing/billing-emails';
import { hasCardOnFile } from '@/modules/billing/card-rules';
import type { BillingNotificationData } from '@/modules/billing/notifications';
import { paidUntilFrom, subscriptionState } from '@/modules/billing/state';
import { currentTermsVersion, upcomingTermsVersion } from '@/modules/billing/terms';
import { ownerQuery, type OwnerQuery } from '@/server/db/owner';
import { withTenant, type TenantTx } from '@/server/db/tenant';
import { getEmailSender, type EmailSender } from '@/server/email/email';

import { reportJobError } from '../sentry';

export type BillingNotifyResult = {
  sent: number;
  skipped: number;
  retried: number;
  failed: number;
};

/** Linhas reservadas por execução. */
const BATCH = 50;
/** Espera depois da 1ª, 2ª, ... 5ª falha, em minutos. A 6ª falha vira `FAILED`. */
const BACKOFF_MINUTES = [1, 5, 30, 120, 720] as const;
const MAX_ATTEMPTS = BACKOFF_MINUTES.length + 1;
const MINUTE = 60_000;

const STATUS_KINDS: ReadonlySet<BillingNotificationKind> = new Set([
  'PAST_DUE',
  'RESTRICTED',
  'SUSPENDED',
]);

/** `data` é JSON do banco: confere o formato antes de usar (nada pessoal entra aqui). */
const dataSchema = z.object({
  paidUntil: z.iso.datetime().optional(),
  amount: z.number().int().optional(),
  periodEnd: z.iso.datetime().optional(),
  plan: z.enum(PlanKey).optional(),
  version: z.string().optional(),
  effectiveAt: z.iso.datetime().optional(),
  days: z.union([z.literal(1), z.literal(3), z.literal(7)]).optional(),
});

type ReservedRow = {
  id: string;
  tenant_id: string;
  kind: BillingNotificationKind;
  data: unknown;
  attempts: number;
};

type Context =
  | { skip: string }
  | {
      recipients: string[];
      hotelName: string;
      slug: string;
      timezone: string;
      hasCard: boolean;
      data: BillingNotificationData;
    };

/** A 6ª falha de um e-mail de cobrança, para o Sentry: só id e kind, nunca o erro do provedor. */
class BillingNotificationFailedError extends Error {
  constructor(id: string, kind: BillingNotificationKind) {
    super(`billing.notify desistiu da notificação ${id} (${kind})`);
    this.name = 'BillingNotificationFailedError';
  }
}

/**
 * Job `billing.notify` (a cada minuto, spec §5.5). Envia os e-mails de cobrança da outbox:
 * 1. linhas `SENDING` com a reserva vencida voltam a `PENDING`;
 * 2. reserva até 50 linhas `PENDING` vencidas com `for update skip locked` (duas execuções nunca
 *    pegam a mesma linha). O relógio é o `now` injetado, não o do banco;
 * 3. por linha, em `withTenant`, relê o hotel e os Donos, confere se a notificação ainda vale e
 *    envia para cada Dono, com a chave de idempotência derivada do id;
 * 4. sucesso → `SENT`; falha → espera de 1, 5, 30, 120 e 720 min e `FAILED` na 6ª.
 *
 * Nenhum endereço vai para a linha, a auditoria, o log ou o Sentry. Um erro fora do envio (banco)
 * deixa a linha `SENDING`, que volta sozinha depois da reserva; no fim o job falha para o pg-boss.
 *
 * `onlyTenantIds` é só para os testes de integração: no banco compartilhado, outros arquivos
 * deixam linhas pendentes que, com mais de 50, tiram a linha do teste do lote. O worker nunca passa.
 */
export async function runBillingNotify(
  deps: { now?: () => Date; sender?: EmailSender; onlyTenantIds?: readonly string[] } = {},
  ownerDb: OwnerQuery = ownerQuery(),
): Promise<BillingNotifyResult> {
  const now = (deps.now ?? (() => new Date()))();
  const sender = deps.sender ?? getEmailSender();
  const only = deps.onlyTenantIds ? [...deps.onlyTenantIds] : null;
  const result: BillingNotifyResult = { sent: 0, skipped: 0, retried: 0, failed: 0 };

  await ownerDb.query(
    `update billing_notification set status = 'PENDING', locked_until = null
      where status = 'SENDING' and locked_until < $1
        and ($2::uuid[] is null or tenant_id = any($2::uuid[]))`,
    [now, only],
  );
  const { rows } = await ownerDb.query<ReservedRow>(
    `update billing_notification set status = 'SENDING',
            locked_until = $1::timestamptz + interval '5 minutes'
      where id in (select id from billing_notification
                    where status = 'PENDING' and next_attempt_at <= $1
                      and ($2::uuid[] is null or tenant_id = any($2::uuid[]))
                    order by next_attempt_at
                    for update skip locked
                    limit ${BATCH})
      returning id::text as id, tenant_id::text as tenant_id, kind::text as kind, data, attempts`,
    [now, only],
  );

  let errors = 0;
  for (const row of rows) {
    try {
      result[await processRow(row, now, sender)] += 1;
    } catch (error) {
      errors += 1;
      console.error(
        JSON.stringify({
          event: 'billing.notify_row_failed',
          id: row.id,
          kind: row.kind,
          error: errorName(error),
        }),
      );
    }
  }
  if (errors > 0) throw new Error(`billing.notify: ${errors} notificação(ões) com erro`);
  return result;
}

async function processRow(
  row: ReservedRow,
  now: Date,
  sender: EmailSender,
): Promise<keyof BillingNotifyResult> {
  const ctx = await withTenant(row.tenant_id, (tx) => loadContext(tx, row, now));
  if ('skip' in ctx) {
    await finish(row, { status: 'SKIPPED', lastError: ctx.skip });
    return 'skipped';
  }

  const env = getEnv();
  const email = buildBillingEmail(row.kind, {
    hotelName: ctx.hotelName,
    slug: ctx.slug,
    appUrl: env.APP_URL.replace(/\/+$/, ''),
    timezone: ctx.timezone,
    hasCard: ctx.hasCard,
    ...(env.EMAIL_REPLY_TO ? { replyTo: env.EMAIL_REPLY_TO } : {}),
    data: ctx.data,
  });

  try {
    // Um e-mail por Dono: os endereços não aparecem uns para os outros. A chave muda por
    // destinatário (o Resend recusa a mesma chave com outro corpo); a ordem é estável.
    for (const [index, to] of ctx.recipients.entries()) {
      await sender.send({
        to,
        ...email,
        ...(env.EMAIL_REPLY_TO ? { replyTo: env.EMAIL_REPLY_TO } : {}),
        idempotencyKey: index === 0 ? row.id : `${row.id}:${index}`,
      });
    }
  } catch (error) {
    const attempts = row.attempts + 1;
    const lastError = errorName(error);
    console.error(
      JSON.stringify({ event: 'billing.notify_send_failed', id: row.id, kind: row.kind, attempts }),
    );
    if (attempts >= MAX_ATTEMPTS) {
      await finish(row, { status: 'FAILED', attempts, lastError });
      reportJobError('billing.notify', new BillingNotificationFailedError(row.id, row.kind));
      return 'failed';
    }
    const wait = BACKOFF_MINUTES[attempts - 1]!;
    await finish(row, {
      status: 'PENDING',
      attempts,
      lastError,
      nextAttemptAt: new Date(now.getTime() + wait * MINUTE),
    });
    return 'retried';
  }

  await withTenant(row.tenant_id, async (tx) => {
    await tx.billingNotification.updateMany({
      where: { id: row.id, status: 'SENDING' },
      data: { status: 'SENT', sentAt: now, lockedUntil: null, lastError: null },
    });
    await recordAudit(tx, {
      actorUserId: null,
      action: 'billing.notification_sent',
      entity: 'billing_notification',
      entityId: row.id,
      metadata: { kind: row.kind },
    });
  });
  return 'sent';
}

/** Relê o hotel na hora do envio e decide se a notificação ainda vale. */
async function loadContext(tx: TenantTx, row: ReservedRow, now: Date): Promise<Context> {
  const parsed = dataSchema.safeParse(row.data);
  if (!parsed.success) return { skip: 'INVALID_DATA' };
  const data: BillingNotificationData = parsed.data;

  const tenant = await tx.tenant.findUnique({
    where: { id: row.tenant_id },
    select: { name: true, slug: true, timezone: true, trialEndsAt: true },
  });
  if (!tenant) return { skip: 'NO_TENANT' };
  const subscription = await tx.subscription.findUnique({
    where: { tenantId: row.tenant_id },
    select: { currentPeriodEnd: true, cardPreapproval: { select: { status: true } } },
  });
  const dates = {
    trialEndsAt: tenant.trialEndsAt,
    currentPeriodEnd: subscription?.currentPeriodEnd ?? null,
  };
  const card: CardSubscriptionStatus | null = subscription?.cardPreapproval?.status ?? null;

  if (!stillValid(row.kind, data, dates, card, now, tenant.timezone)) return { skip: 'STALE' };

  const recipients = await ownerRecipients(tx, row.tenant_id);
  if (recipients.length === 0) return { skip: 'NO_RECIPIENTS' };

  return {
    recipients,
    hotelName: tenant.name,
    slug: tenant.slug,
    timezone: tenant.timezone,
    hasCard: hasCardOnFile(card),
    data,
  };
}

/**
 * Atraso e "vence em breve" só saem se ainda valem: o hotel pode ter pago depois de a linha
 * entrar (o vencimento mudou). O aviso dos termos só sai se a versão ainda é a anunciada ou a
 * vigente (uma mais nova pode ter entrado depois). Os outros kinds sempre saem.
 */
function stillValid(
  kind: BillingNotificationKind,
  data: BillingNotificationData,
  dates: { trialEndsAt: Date; currentPeriodEnd: Date | null },
  card: CardSubscriptionStatus | null,
  now: Date,
  tz: string,
): boolean {
  const samePaidUntil = data.paidUntil === paidUntilFrom(dates).toISOString();
  if (STATUS_KINDS.has(kind)) {
    return samePaidUntil && subscriptionState(now, dates, tz) === (kind as TenantStatus);
  }
  if (kind === 'DUE_SOON') {
    const state = subscriptionState(now, dates, tz);
    return samePaidUntil && (state === 'TRIAL' || state === 'ACTIVE') && card !== 'AUTHORIZED';
  }
  if (kind === 'TERMS_UPDATED') {
    if (!data.version) return false;
    return (
      data.version === currentTermsVersion(now).version ||
      data.version === upcomingTermsVersion(now)?.version
    );
  }
  return true;
}

/** E-mails distintos dos Donos do hotel (`member.role = 'owner'`), em ordem estável. */
export async function ownerRecipients(tx: TenantTx, tenantId: string): Promise<string[]> {
  const rows = await tx.$queryRaw<{ email: string }[]>`
    select distinct u.email
      from member m join "user" u on u.id = m.user_id
     where m.organization_id = ${tenantId}::uuid and m.role = 'owner'
     order by u.email`;
  return rows.map((r) => r.email);
}

async function finish(
  row: ReservedRow,
  change: {
    status: 'PENDING' | 'SKIPPED' | 'FAILED';
    lastError: string;
    attempts?: number;
    nextAttemptAt?: Date;
  },
): Promise<void> {
  await withTenant(row.tenant_id, (tx) =>
    tx.billingNotification.updateMany({
      where: { id: row.id, status: 'SENDING' },
      data: {
        status: change.status,
        lockedUntil: null,
        lastError: change.lastError,
        ...(change.attempts === undefined ? {} : { attempts: change.attempts }),
        ...(change.nextAttemptAt ? { nextAttemptAt: change.nextAttemptAt } : {}),
      },
    }),
  );
}

/** Só o nome da classe: a mensagem do provedor pode trazer o endereço. */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name.slice(0, 64) : 'UNKNOWN';
}
