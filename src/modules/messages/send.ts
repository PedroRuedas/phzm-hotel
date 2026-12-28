/**
 * Envio da caixa de saída de um hotel (spec 5B §5.5.7), chamado pelo job `messages.send`.
 *
 * Por hotel, tudo em `withTenant`:
 * 1. Linhas `SENDING` há mais de 10 min (o worker caiu no meio) voltam a `QUEUED`. O instante da
 *    reivindicação fica em `next_attempt_at`.
 * 2. Reivindica até 50 linhas `QUEUED` vencidas (`next_attempt_at <= now`): `SENDING`,
 *    `attempts + 1`, numa transação (`FOR UPDATE SKIP LOCKED`).
 * 3. Por linha, relê o hóspede (telefone, e-mail, autorização, anonimização), a supressão do
 *    número, o status da reserva e o `stale_at`, e cancela em vez de enviar quando algo não vale
 *    mais (Review Focus 3). A reserva cancelada cancela a linha mesmo que ela tenha voltado à fila
 *    depois do cancelamento (nova tentativa, devolução ou `SENDING` antigo).
 *    O hotel suspenso cancela só o WhatsApp (o e-mail é aviso da reserva).
 * 4. Envia fora de transação (HTTP nunca dentro de uma) e grava o resultado numa transação nova:
 *    `SENT`, nova tentativa (`RATE_LIMITED`/`UNAVAILABLE`, com a espera de `retry.ts`) ou
 *    `FAILED` (`RECIPIENT`/`BAD_REQUEST`/`TEMPLATE`, ou tentativas esgotadas) com o audit
 *    `message.failed` de ator nulo.
 *
 * `UNAUTHORIZED` (o token da plataforma venceu) devolve a linha à fila sem contar a tentativa e
 * bloqueia só o WhatsApp no resto da passada (`ctx.whatsappBlocked`, que quem chama leva para os
 * hotéis seguintes): as linhas de WhatsApp que faltavam voltam à fila sem gastar a tentativa e o
 * e-mail, canal paralelo da reserva (§5.5.4), continua saindo. Nada aqui vai para log com
 * telefone, e-mail, nome ou parâmetros: só códigos curtos em `last_error`.
 */
import { z } from 'zod';

import { buildMessageEmail } from './emails';
import { nextAttemptDelayMs } from './retry';
import { buildComponents, TemplateParamError, TEMPLATES, type TemplateName } from './templates';

import { getBrand } from '@/brands/registry';
import { recordAudit } from '@/modules/audit/audit';
import { isPanelLocked } from '@/modules/billing/gates';
import { phoneLookupOf, whatsappOptInState } from '@/modules/messages/consent';
import { WaError, type WhatsAppClient } from '@/modules/whatsapp/api/client';
import { normalizeWaId } from '@/modules/whatsapp/phone';
import { withTenant, type TenantTx } from '@/server/db/tenant';
import type { EmailSender } from '@/server/email/email';
import { openBound, SecretError } from '@/server/security/secrets';

/** Linhas por hotel e por passada (o resto fica para o próximo minuto). */
export const SEND_BATCH = 50;
/** `SENDING` há mais que isso é envio interrompido. */
export const SENDING_TIMEOUT_MS = 10 * 60_000;

export type SendContext = {
  /** `null`: WhatsApp não configurado (as linhas de WhatsApp são canceladas). */
  whatsapp: WhatsAppClient | null;
  email: EmailSender;
  now: Date;
  /**
   * A Meta já recusou o token nesta passada: as linhas de WhatsApp voltam à fila sem envio (sem
   * gastar a tentativa). `sendTenantMessages` liga o campo quando recebe `UNAUTHORIZED`.
   */
  whatsappBlocked?: boolean;
};

export type TenantSendResult = {
  sent: number;
  failed: number;
  cancelled: number;
  /** Códigos para o Sentry (`WA_TEMPLATE`): só o código, nunca valores. */
  alerts: string[];
  /** A Meta recusou o token neste hotel (o WhatsApp fica bloqueado no resto da passada). */
  unauthorized: boolean;
};

function isTemplateName(value: unknown): value is TemplateName {
  return (
    typeof value === 'string' &&
    Object.hasOwn(TEMPLATES, value) &&
    TEMPLATES[value as TemplateName].kind === 'template'
  );
}

/** A linha reivindicada, validada (o job lê o outbox como fronteira). */
const claimedSchema = z.object({
  id: z.string().min(1),
  channel: z.enum(['WHATSAPP', 'EMAIL']),
  template: z.custom<TemplateName>(isTemplateName),
  guest_id: z.string().nullable(),
  reservation_id: z.string().nullable(),
  params_enc: z.string().nullable(),
  stale_at: z.date().nullable(),
  attempts: z.number().int(),
});

type Claimed = z.infer<typeof claimedSchema>;

const paramsSchema = z.record(z.string(), z.string());

type Hotel = {
  name: string;
  suspended: boolean;
  brandColor: string;
  whatsappContact: string | null;
};

type Outcome =
  | { kind: 'sent'; providerMessageId: string | null; toLookup?: string; toLast4?: string }
  | { kind: 'cancel'; code: string }
  /** Volta à fila sem gastar a tentativa (WhatsApp bloqueado nesta passada). */
  | { kind: 'release' }
  | { kind: 'retry'; code: string; metaCode?: number | null }
  | { kind: 'fail'; code: string; metaCode?: number | null; alert?: string }
  | { kind: 'unauthorized'; code: string; metaCode: number | null };

type Ready =
  | {
      kind: 'whatsapp';
      to: string;
      toLookup: string;
      template: TemplateName;
      params: Record<string, string>;
    }
  | { kind: 'email'; to: string; template: TemplateName; params: Record<string, string> };

/** Devolve `SENDING` antigos à fila e reivindica o lote. */
async function claim(tenantId: string, now: Date): Promise<{ rows: Claimed[]; invalid: string[] }> {
  return withTenant(tenantId, async (tx) => {
    await tx.messageLog.updateMany({
      where: {
        tenantId,
        status: 'SENDING',
        nextAttemptAt: { lt: new Date(now.getTime() - SENDING_TIMEOUT_MS) },
      },
      data: { status: 'QUEUED' },
    });
    const raw = await tx.$queryRaw<unknown[]>`
      update message_log m
         set status = 'SENDING'::message_status,
             attempts = m.attempts + 1,
             next_attempt_at = ${now}
       where m.id in (
         select q.id from message_log q
          where q.tenant_id = ${tenantId}::uuid
            and q.status = 'QUEUED'::message_status
            and q.next_attempt_at <= ${now}
          order by q.next_attempt_at, q.id
          limit ${SEND_BATCH}
          for update skip locked)
      returning m.id::text as id, m.channel::text as channel, m.template,
                m.guest_id::text as guest_id, m.reservation_id::text as reservation_id,
                m.params_enc, m.stale_at, m.attempts`;
    const rows: Claimed[] = [];
    const invalid: string[] = [];
    for (const item of raw) {
      const parsed = claimedSchema.safeParse(item);
      if (parsed.success) {
        rows.push(parsed.data);
      } else {
        const id = (item as { id?: unknown }).id;
        if (typeof id === 'string') invalid.push(id);
      }
    }
    return { rows, invalid };
  });
}

async function readHotel(tenantId: string): Promise<Hotel> {
  return withTenant(tenantId, async (tx) => {
    const tenant = await tx.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { name: true, status: true, brandKey: true },
    });
    const settings = await tx.tenantSettings.findFirst({
      where: { tenantId },
      select: { whatsappContact: true },
    });
    return {
      name: tenant.name,
      suspended: isPanelLocked(tenant.status),
      // A cor em hex vale no e-mail; outro formato (oklch das marcas) cai na cor padrão.
      brandColor: getBrand(tenant.brandKey)?.light.primary ?? '',
      whatsappContact: settings?.whatsappContact ?? null,
    };
  });
}

/** Parâmetros do template, abertos com o AAD da linha. */
function openParams(
  tenantId: string,
  row: Claimed,
): { kind: 'params'; params: Record<string, string> } | Outcome {
  if (!row.params_enc) return { kind: 'fail', code: 'PARAMS_MISSING' };
  let plain: string;
  try {
    plain = openBound(row.params_enc, 'messages', `${tenantId}:${row.id}`);
  } catch (error) {
    // Sem a chave (ou chave trocada) no worker: configuração, não a linha. Tenta de novo.
    if (error instanceof SecretError) return { kind: 'retry', code: 'PARAMS_UNREADABLE' };
    throw error;
  }
  let json: unknown;
  try {
    json = JSON.parse(plain);
  } catch {
    return { kind: 'fail', code: 'PARAMS_INVALID' };
  }
  const parsed = paramsSchema.safeParse(json);
  return parsed.success
    ? { kind: 'params', params: parsed.data }
    : { kind: 'fail', code: 'PARAMS_INVALID' };
}

/**
 * Relê o que decide se a linha ainda pode sair. Devolve o destino de agora (o telefone e o
 * e-mail valem como estão no hóspede neste momento) ou o motivo do cancelamento.
 */
async function prepare(
  tenantId: string,
  row: Claimed,
  hotel: Hotel,
  ctx: SendContext,
): Promise<Ready | Outcome> {
  if (row.stale_at && row.stale_at <= ctx.now) return { kind: 'cancel', code: 'STALE' };
  if (!row.guest_id) return { kind: 'cancel', code: 'NO_GUEST' };
  const guestId = row.guest_id;
  const reservationId = row.reservation_id;
  const read = await withTenant(tenantId, async (tx) => {
    const reservation = reservationId
      ? await tx.reservation.findFirst({
          where: { tenantId, id: reservationId },
          select: { status: true },
        })
      : null;
    const reservationCancelled = reservation?.status === 'CANCELLED';
    const guest = await tx.guest.findFirst({
      where: { tenantId, id: guestId },
      select: {
        phone: true,
        email: true,
        whatsappOptInAt: true,
        whatsappOptOutAt: true,
        anonymizedAt: true,
      },
    });
    if (!guest || row.channel !== 'WHATSAPP') {
      return { guest, suppressed: false, reservationCancelled };
    }
    const lookup = phoneLookupOf(guest.phone);
    if (!lookup) return { guest, suppressed: false, reservationCancelled };
    const rows = await tx.$queryRaw<{ suppressed: boolean }[]>`
      select public.whatsapp_is_suppressed(${lookup}) as suppressed`;
    return { guest, suppressed: rows[0]?.suppressed ?? false, reservationCancelled };
  });
  const { guest, suppressed, reservationCancelled } = read;
  // `cancelQueuedMessages` só pega `QUEUED`: a linha que estava `SENDING` no cancelamento e voltou
  // à fila (nova tentativa, devolução, `SENDING` antigo) para aqui.
  if (reservationCancelled) return { kind: 'cancel', code: 'RESERVATION_CANCELLED' };
  if (!guest) return { kind: 'cancel', code: 'NO_GUEST' };
  if (guest.anonymizedAt) return { kind: 'cancel', code: 'ANONYMIZED' };

  if (row.channel === 'WHATSAPP') {
    if (!ctx.whatsapp) return { kind: 'cancel', code: 'NOT_CONFIGURED' };
    if (hotel.suspended) return { kind: 'cancel', code: 'SUSPENDED' };
    if (whatsappOptInState(guest) !== 'OPTED_IN') return { kind: 'cancel', code: 'OPT_OUT' };
    const to = guest.phone ? normalizeWaId(guest.phone) : null;
    if (!to) return { kind: 'cancel', code: 'NO_PHONE' };
    const toLookup = phoneLookupOf(guest.phone);
    // O número é válido, mas não deu para calcular o hash: falta a chave no worker. Configuração,
    // não a linha (e a supressão não pôde ser conferida): tenta de novo, como em `openParams`.
    if (!toLookup) return { kind: 'retry', code: 'PARAMS_UNREADABLE' };
    if (suppressed) return { kind: 'cancel', code: 'SUPPRESSED' };
    const opened = openParams(tenantId, row);
    if (opened.kind !== 'params') return opened;
    if (ctx.whatsappBlocked) return { kind: 'release' };
    return { kind: 'whatsapp', to, toLookup, template: row.template, params: opened.params };
  }

  const email = guest.email?.trim();
  if (!email) return { kind: 'cancel', code: 'NO_EMAIL' };
  const opened = openParams(tenantId, row);
  if (opened.kind !== 'params') return opened;
  return { kind: 'email', to: email, template: row.template, params: opened.params };
}

function isReady(value: Ready | Outcome): value is Ready {
  return value.kind === 'whatsapp' || value.kind === 'email';
}

/** Erro da Meta → o que fazer com a linha (§5.5.7). `last_error` = `WA_<metaCode ?? code>`. */
function outcomeOfWaError(error: WaError): Outcome {
  const code = `WA_${error.metaCode ?? error.code}`;
  switch (error.code) {
    case 'RATE_LIMITED':
    case 'UNAVAILABLE':
      return { kind: 'retry', code, metaCode: error.metaCode };
    case 'TEMPLATE':
      return { kind: 'fail', code, metaCode: error.metaCode, alert: 'WA_TEMPLATE' };
    case 'UNAUTHORIZED':
      return { kind: 'unauthorized', code, metaCode: error.metaCode };
    case 'RECIPIENT':
    case 'BAD_REQUEST':
      return { kind: 'fail', code, metaCode: error.metaCode };
  }
}

/** Chama a Meta ou o Resend, fora de transação. */
async function deliver(
  ready: Ready,
  rowId: string,
  hotel: Hotel,
  ctx: SendContext,
): Promise<Outcome> {
  if (ready.kind === 'whatsapp') {
    let components;
    try {
      components = buildComponents(ready.template, ready.params);
    } catch (error) {
      if (error instanceof TemplateParamError) return { kind: 'fail', code: error.message };
      throw error;
    }
    try {
      const { messageId } = await ctx.whatsapp!.sendTemplate({
        to: ready.to,
        template: ready.template,
        language: 'pt_BR',
        components,
      });
      return {
        kind: 'sent',
        providerMessageId: messageId,
        toLookup: ready.toLookup,
        toLast4: ready.to.slice(-4),
      };
    } catch (error) {
      if (error instanceof WaError) return outcomeOfWaError(error);
      return { kind: 'retry', code: 'WA_UNAVAILABLE' };
    }
  }

  const message = buildMessageEmail(ready.template, ready.params, {
    hotelName: hotel.name,
    color: hotel.brandColor,
    whatsappContact: hotel.whatsappContact,
  });
  try {
    // O id da linha como `Idempotency-Key`: a volta de `SENDING` para a fila não repete o e-mail.
    await ctx.email.send({ ...message, to: ready.to, idempotencyKey: rowId });
    return { kind: 'sent', providerMessageId: null };
  } catch {
    return { kind: 'retry', code: 'EMAIL_UNAVAILABLE' };
  }
}

type Final = 'sent' | 'failed' | 'cancelled' | 'retried' | 'released' | 'skipped';

/**
 * O hóspede da linha ainda pode ter o rastro do número (`to_lookup`, `to_last4`)? Não, se foi
 * anonimizado durante a chamada à Meta (§5.6): a anonimização limpa a linha `SENDING`, e o
 * `finish` não pode regravar o hash. `FOR SHARE` no hóspede espera a anonimização em curso
 * terminar (ela atualiza o hóspede antes do `message_log`, na mesma transação) e lê o valor já
 * gravado; se o `finish` trava primeiro, a anonimização espera e limpa a linha depois.
 */
async function guestKeepsTrace(tx: TenantTx, tenantId: string, rowId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ anonymized: boolean }[]>`
    select g.anonymized_at is not null as anonymized
      from message_log m
      join guest g on g.tenant_id = m.tenant_id and g.id = m.guest_id
     where m.tenant_id = ${tenantId}::uuid and m.id = ${rowId}::uuid
       for share of g`;
  return rows.length === 1 && !rows[0]!.anonymized;
}

/** Grava o resultado numa transação nova; só mexe na linha que ainda está `SENDING`. */
async function finish(
  tenantId: string,
  row: Pick<Claimed, 'id' | 'attempts'>,
  outcome: Outcome,
  now: Date,
): Promise<Final> {
  return withTenant(tenantId, async (tx) => {
    const where = { tenantId, id: row.id, status: 'SENDING' as const };
    const metaCodeOf = (o: { metaCode?: number | null }) =>
      o.metaCode === undefined || o.metaCode === null ? null : String(o.metaCode);

    if (outcome.kind === 'sent') {
      const trace =
        outcome.toLookup && (await guestKeepsTrace(tx, tenantId, row.id))
          ? { toLookup: outcome.toLookup, toLast4: outcome.toLast4 }
          : {};
      const { count } = await tx.messageLog.updateMany({
        where,
        data: {
          status: 'SENT',
          providerMessageId: outcome.providerMessageId,
          sentAt: now,
          lastError: null,
          ...trace,
        },
      });
      return count === 1 ? 'sent' : 'skipped';
    }
    if (outcome.kind === 'cancel') {
      const { count } = await tx.messageLog.updateMany({
        where,
        data: { status: 'CANCELLED', lastError: outcome.code },
      });
      return count === 1 ? 'cancelled' : 'skipped';
    }
    if (outcome.kind === 'release') {
      const { count } = await tx.messageLog.updateMany({
        where,
        data: { status: 'QUEUED', attempts: { decrement: 1 } },
      });
      return count === 1 ? 'released' : 'skipped';
    }
    if (outcome.kind === 'unauthorized') {
      // Não é culpa da linha: volta à fila sem gastar a tentativa.
      const { count } = await tx.messageLog.updateMany({
        where,
        data: {
          status: 'QUEUED',
          attempts: { decrement: 1 },
          nextAttemptAt: now,
          lastError: outcome.code,
          metaCode: metaCodeOf(outcome),
        },
      });
      return count === 1 ? 'released' : 'skipped';
    }
    if (outcome.kind === 'retry') {
      const delay = nextAttemptDelayMs(row.attempts);
      if (delay !== null) {
        const { count } = await tx.messageLog.updateMany({
          where,
          data: {
            status: 'QUEUED',
            nextAttemptAt: new Date(now.getTime() + delay),
            lastError: outcome.code,
            metaCode: metaCodeOf(outcome),
          },
        });
        return count === 1 ? 'retried' : 'skipped';
      }
    }
    // `fail`, ou `retry` sem tentativas sobrando.
    const { count } = await tx.messageLog.updateMany({
      where,
      data: {
        status: 'FAILED',
        failedAt: now,
        lastError: outcome.code,
        metaCode: metaCodeOf(outcome),
      },
    });
    if (count !== 1) return 'skipped';
    await recordAudit(tx, {
      actorUserId: null,
      action: 'message.failed',
      entity: 'message_log',
      entityId: row.id,
      metadata: { messageId: row.id, code: outcome.code },
    });
    return 'failed';
  });
}

function tally(result: TenantSendResult, final: Final): void {
  if (final === 'sent') result.sent += 1;
  else if (final === 'failed') result.failed += 1;
  else if (final === 'cancelled') result.cancelled += 1;
}

/**
 * Uma passada na caixa de saída de um hotel. Com `UNAUTHORIZED`, liga `ctx.whatsappBlocked` (o
 * mesmo objeto segue para os hotéis seguintes) e continua: o e-mail não depende do WhatsApp.
 */
export async function sendTenantMessages(
  tenantId: string,
  ctx: SendContext,
): Promise<TenantSendResult> {
  const result: TenantSendResult = {
    sent: 0,
    failed: 0,
    cancelled: 0,
    alerts: [],
    unauthorized: false,
  };
  const { rows, invalid } = await claim(tenantId, ctx.now);
  for (const id of invalid) {
    tally(
      result,
      await finish(tenantId, { id, attempts: 1 }, { kind: 'fail', code: 'ROW_INVALID' }, ctx.now),
    );
  }
  if (rows.length === 0) return result;
  const hotel = await readHotel(tenantId);

  for (const row of rows) {
    const prepared = await prepare(tenantId, row, hotel, ctx);
    const outcome = isReady(prepared) ? await deliver(prepared, row.id, hotel, ctx) : prepared;
    tally(result, await finish(tenantId, row, outcome, ctx.now));
    if (outcome.kind === 'fail' && outcome.alert) result.alerts.push(outcome.alert);
    if (outcome.kind === 'unauthorized') {
      result.unauthorized = true;
      ctx.whatsappBlocked = true;
    }
  }
  return result;
}
