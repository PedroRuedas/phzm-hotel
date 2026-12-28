/**
 * Webhook da Meta (`/api/webhooks/whatsapp`), público (spec 5B §5.5.6).
 *
 * A única credencial é a assinatura `X-Hub-Signature-256` do corpo cru com `WHATSAPP_APP_SECRET`:
 * sem segredo, sem assinatura ou com ela errada → 401 sem tocar no banco. Depois de uma assinatura
 * válida a resposta é sempre 200 (a Meta só reenvia em não-200), mesmo com corpo fora do formato,
 * `wamid` desconhecido ou falha num item.
 *
 * Ordem, dentro de um orçamento de 3 s (o que sobrar se perde, e os status vêm antes porque
 * importam mais):
 * 1. **Status** (`statuses[]`): o hotel vem de `message_log_lookup` (SECURITY DEFINER) e a linha é
 *    atualizada em `withTenant`, só para frente (`advanceStatus`).
 * 2. **Mensagens recebidas** (`messages[]`): o conteúdo nunca é gravado. "PARAR"/"SAIR"/"STOP"
 *    grava a supressão global do número (todos os hotéis) e confirma; "VOLTAR" apaga e confirma;
 *    outro texto recebe a resposta automática (uma por número por dia), só se algum hotel já
 *    mandou mensagem àquele número. As respostas são mensagens de sessão (`sendText`), fora de
 *    transação. Com hotel encontrado, cada resposta vira uma linha de `message_log` já com o
 *    status final; sem hotel, nada é gravado.
 *
 * Logs só com `{ event, tenantId, code }`: nunca telefone, texto ou corpo.
 */
import { createHash, timingSafeEqual } from 'node:crypto';

import { z } from 'zod';

import { WaError, type WhatsAppClient } from './api/client';
import { getWhatsAppClient, whatsappSenderId } from './api/get-client';
import { normalizeWaId } from './phone';
import { verifyMetaSignature } from './signature';
import { advanceStatus, type MetaStatusName } from './status';

import { phoneLookupOf } from '@/modules/messages/consent';
import { sessionText, type SessionMessage } from '@/modules/messages/templates';
import { db } from '@/server/db/client';
import { withTenant } from '@/server/db/tenant';
import { consumeRateLimit } from '@/server/security/rate-limit';

/** A Meta manda até 3 MB por notificação. */
export const WHATSAPP_WEBHOOK_MAX_BYTES = 4 * 1024 * 1024;
/** Orçamento do processamento inline. */
export const WHATSAPP_WEBHOOK_BUDGET_MS = 3000;
/** Uma resposta automática por número a cada 24 h. */
const AUTOREPLY_WINDOW_SECONDS = 86_400;

export type WhatsappWebhookDeps = {
  /** Cliente das respostas de sessão; padrão `getWhatsAppClient()` (`null` = não configurado). */
  client?: WhatsAppClient | null;
  now?: () => Date;
  budgetMs?: number;
};

export type WhatsappWebhookInput = { rawBody: Uint8Array; signature: string | null };

// Só os campos usados. Cada item é validado sozinho: um item estranho não derruba os outros.
const statusSchema = z.object({
  id: z.string().min(1).max(256),
  status: z.enum(['sent', 'delivered', 'read', 'failed']),
  timestamp: z
    .string()
    .regex(/^\d{1,12}$/)
    .optional(),
  pricing: z.object({ category: z.string().min(1).max(64).optional() }).optional(),
  errors: z.array(z.object({ code: z.number().int() })).optional(),
});

const inboundSchema = z.object({
  from: z.string().min(1).max(32),
  id: z.string().min(1).max(256),
  text: z.object({ body: z.string() }).optional(),
});

const bodySchema = z.object({
  entry: z.array(
    z.object({
      changes: z
        .array(
          z.object({
            value: z
              .object({
                statuses: z.array(z.unknown()).optional(),
                messages: z.array(z.unknown()).optional(),
              })
              .optional(),
          }),
        )
        .optional(),
    }),
  ),
});

type StatusEvent = z.infer<typeof statusSchema>;
type InboundEvent = z.infer<typeof inboundSchema>;

function parseEvents(rawBody: Uint8Array): { statuses: StatusEvent[]; messages: InboundEvent[] } {
  const events = { statuses: [] as StatusEvent[], messages: [] as InboundEvent[] };
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(rawBody));
  } catch {
    return events;
  }
  const body = bodySchema.safeParse(json);
  if (!body.success) return events;
  for (const entry of body.data.entry) {
    for (const change of entry.changes ?? []) {
      for (const item of change.value?.statuses ?? []) {
        const parsed = statusSchema.safeParse(item);
        if (parsed.success) events.statuses.push(parsed.data);
      }
      for (const item of change.value?.messages ?? []) {
        const parsed = inboundSchema.safeParse(item);
        if (parsed.success) events.messages.push(parsed.data);
      }
    }
  }
  return events;
}

/**
 * `hub.verify_token` da verificação da Meta contra `WHATSAPP_VERIFY_TOKEN`, em tempo constante
 * (compara os hashes, que têm o mesmo tamanho). Sem token configurado ou recebido → `false`.
 */
export function verifyWebhookToken(received: string | null): boolean {
  const expected = process.env.WHATSAPP_VERIFY_TOKEN?.trim();
  if (!expected || !received) return false;
  const a = createHash('sha256').update(received, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}

/** "PARAR"/"SAIR"/"STOP" ou "VOLTAR", sem acento, maiúsculas e espaços nas pontas. */
export function inboundCommand(text: string | undefined): 'STOP' | 'START' | null {
  if (!text) return null;
  const word = text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .trim()
    .replace(/[.!]+$/, '')
    .trim()
    .toUpperCase();
  if (word === 'PARAR' || word === 'SAIR' || word === 'STOP') return 'STOP';
  if (word === 'VOLTAR') return 'START';
  return null;
}

function logFailure(event: string, tenantId: string | null, code: string): void {
  console.error(JSON.stringify({ event, tenantId, code }));
}

function errorCode(error: unknown): string {
  if (error instanceof WaError) return error.message;
  return error instanceof Error ? error.name : 'UNEXPECTED';
}

/** Instante do evento (segundos Unix da Meta); fora do formato, agora. */
function metaTime(timestamp: string | undefined, now: Date): Date {
  const seconds = timestamp ? Number(timestamp) : NaN;
  return Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000) : now;
}

async function applyStatus(event: StatusEvent, now: Date): Promise<void> {
  const rows = await db.$queryRaw<{ tenant_id: string; id: string }[]>`
    select tenant_id::text as tenant_id, id::text as id
      from public.message_log_lookup(${event.id})`;
  const found = rows[0];
  // Desconhecido (de outro app da conta, ou linha já apagada): ignorado.
  if (!found) return;
  const at = metaTime(event.timestamp, now);
  const incoming: MetaStatusName = event.status;
  await withTenant(found.tenant_id, async (tx) => {
    const row = await tx.messageLog.findFirst({
      where: { tenantId: found.tenant_id, id: found.id },
      select: { status: true },
    });
    if (!row) return;
    const next = advanceStatus(row.status, incoming);
    if (!next) return;
    const metaCode = event.errors?.[0]?.code;
    const category = event.pricing?.category;
    await tx.messageLog.updateMany({
      // Condicional ao status lido: dois webhooks ao mesmo tempo não andam para trás.
      where: { tenantId: found.tenant_id, id: found.id, status: row.status },
      data: {
        status: next,
        ...(category ? { pricingCategory: category } : {}),
        ...(next === 'SENT' ? { sentAt: at } : {}),
        ...(next === 'DELIVERED' ? { deliveredAt: at } : {}),
        ...(next === 'READ' ? { readAt: at } : {}),
        ...(next === 'FAILED'
          ? {
              failedAt: at,
              metaCode: metaCode === undefined ? null : String(metaCode),
              lastError: `WA_${metaCode ?? 'FAILED'}`,
            }
          : {}),
      },
    });
  });
}

type Hotel = { tenantId: string; guestId: string | null };

/** O hotel (e o hóspede) da última mensagem de WhatsApp enviada àquele número. */
async function inboundHotel(toLookup: string): Promise<Hotel | null> {
  const rows = await db.$queryRaw<{ tenant_id: string; guest_id: string | null }[]>`
    select tenant_id::text as tenant_id, guest_id::text as guest_id
      from public.whatsapp_inbound_lookup(${toLookup})`;
  const row = rows[0];
  return row ? { tenantId: row.tenant_id, guestId: row.guest_id } : null;
}

async function alreadyAnswered(tenantId: string, idempotencyKey: string): Promise<boolean> {
  return withTenant(tenantId, async (tx) => {
    const row = await tx.messageLog.findFirst({
      where: { tenantId, idempotencyKey },
      select: { id: true },
    });
    return row !== null;
  });
}

async function autoReplyParams(tenantId: string): Promise<Record<string, string>> {
  return withTenant(tenantId, async (tx) => {
    const tenant = await tx.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { name: true },
    });
    const settings = await tx.tenantSettings.findFirst({
      where: { tenantId },
      select: { whatsappContact: true },
    });
    return { hotel: tenant.name, contato: settings?.whatsappContact ?? '' };
  });
}

type Sent =
  | { status: 'SENT'; providerMessageId: string }
  | { status: 'FAILED'; code: string; metaCode: number | null };

async function sendSession(
  client: WhatsAppClient,
  to: string,
  template: SessionMessage,
  params: Record<string, string>,
): Promise<Sent> {
  try {
    const { messageId } = await client.sendText({ to, body: sessionText(template, params) });
    return { status: 'SENT', providerMessageId: messageId };
  } catch (error) {
    if (error instanceof WaError) {
      return {
        status: 'FAILED',
        code: `WA_${error.metaCode ?? error.code}`,
        metaCode: error.metaCode,
      };
    }
    return { status: 'FAILED', code: 'WA_UNAVAILABLE', metaCode: null };
  }
}

async function handleInbound(
  event: InboundEvent,
  client: WhatsAppClient | null,
  now: Date,
): Promise<void> {
  const to = normalizeWaId(event.from);
  if (!to) return;
  const toLookup = phoneLookupOf(to);
  // Sem a chave do hash não há como casar o número com nada.
  if (!toLookup) return;

  const command = inboundCommand(event.text?.body);
  // A supressão vale mesmo sem hotel encontrado e mesmo sem WhatsApp para confirmar.
  if (command === 'STOP') await db.$executeRaw`select public.whatsapp_suppress(${toLookup})`;
  if (command === 'START') await db.$executeRaw`select public.whatsapp_unsuppress(${toLookup})`;

  const template: SessionMessage =
    command === 'STOP'
      ? 'opt_out_confirmacao'
      : command === 'START'
        ? 'opt_in_confirmacao'
        : 'resposta_automatica';
  const hotel = await inboundHotel(toLookup);
  if (!hotel && template === 'resposta_automatica') return;
  if (!client) return;

  const idempotencyKey = `${template}:${toLookup}:${event.id}`;
  // A Meta reenviou a mesma mensagem: a resposta já saiu.
  if (hotel && (await alreadyAnswered(hotel.tenantId, idempotencyKey))) return;

  let params: Record<string, string> = {};
  if (template === 'resposta_automatica' && hotel) {
    const limit = await consumeRateLimit(
      `wa:autoreply:${toLookup}`,
      1,
      AUTOREPLY_WINDOW_SECONDS,
      now,
    );
    if (!limit.allowed) return;
    params = await autoReplyParams(hotel.tenantId);
  }

  const result = await sendSession(client, to, template, params);
  if (result.status === 'FAILED') {
    logFailure('whatsapp.session_reply_failed', hotel?.tenantId ?? null, result.code);
  }
  if (!hotel) return;

  await withTenant(hotel.tenantId, async (tx) => {
    await tx.messageLog.createMany({
      data: [
        {
          tenantId: hotel.tenantId,
          guestId: hotel.guestId,
          channel: 'WHATSAPP',
          template,
          status: result.status,
          idempotencyKey,
          toLookup,
          toLast4: to.slice(-4),
          senderId: whatsappSenderId(),
          attempts: 1,
          nextAttemptAt: now,
          ...(result.status === 'SENT'
            ? { providerMessageId: result.providerMessageId, sentAt: now }
            : {
                failedAt: now,
                lastError: result.code,
                metaCode: result.metaCode === null ? null : String(result.metaCode),
              }),
        },
      ],
      skipDuplicates: true,
    });
  });
}

/** 401 só para segredo ausente ou assinatura inválida (sem tocar no banco); o resto é 200. */
export async function handleWhatsappWebhook(
  input: WhatsappWebhookInput,
  deps: WhatsappWebhookDeps = {},
): Promise<{ status: 200 | 401 }> {
  const secret = process.env.WHATSAPP_APP_SECRET?.trim();
  if (!secret || !verifyMetaSignature(input.rawBody, input.signature, secret)) {
    return { status: 401 };
  }
  const clock = deps.now ?? (() => new Date());
  const budgetMs = deps.budgetMs ?? WHATSAPP_WEBHOOK_BUDGET_MS;
  const started = clock().getTime();
  const overBudget = () => clock().getTime() - started > budgetMs;

  const { statuses, messages } = parseEvents(input.rawBody);
  for (const event of statuses) {
    if (overBudget()) return { status: 200 };
    try {
      await applyStatus(event, clock());
    } catch (error) {
      logFailure('whatsapp.status_failed', null, errorCode(error));
    }
  }

  const client = deps.client === undefined ? getWhatsAppClient() : deps.client;
  for (const event of messages) {
    if (overBudget()) return { status: 200 };
    try {
      await handleInbound(event, client, clock());
    } catch (error) {
      logFailure('whatsapp.inbound_failed', null, errorCode(error));
    }
  }
  return { status: 200 };
}
