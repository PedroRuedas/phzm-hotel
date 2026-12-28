/**
 * Webhook do Mercado Pago da plataforma (`POST /api/webhooks/mercadopago/plataforma`), público.
 *
 * O corpo nunca é confiável: ele só diz QUAL objeto conferir. A assinatura (`x-signature`, HMAC com
 * `MP_PLATFORM_WEBHOOK_SECRET`) é exigida antes de qualquer leitura do banco. Depois, o despacho é
 * por tópico (spec 6B §5.3):
 * - `payment`: `subscription_payment_lookup` acha o hotel e a cobrança; linha `CARD_MP` vai para
 *   `syncCardPaymentReversal` (estorno/contestação), o resto para `syncSubscriptionPayment` (Pix);
 * - `subscription_preapproval`: `subscription_preapproval_lookup` → `syncCardSubscription`;
 * - `subscription_authorized_payment`: a cobrança no MP (token da plataforma) diz o preapproval,
 *   a lookup diz o hotel → `syncAuthorizedPayment`.
 * Toda sincronização reconsulta o MP com o token da plataforma, em `withTenant`.
 *
 * Depois de uma assinatura válida a resposta é sempre 200, mesmo para tópico desconhecido, id
 * desconhecido ou MP fora do ar (não vira oráculo): as varreduras do worker terminam o que faltar.
 */
import { z } from 'zod';

import { MpError } from '@/modules/payments/mp/client';
import { verifyMpSignature } from '@/modules/payments/mp/signature';
import { db } from '@/server/db/client';
import { withTenant } from '@/server/db/tenant';

import { syncAuthorizedPayment, syncCardPaymentReversal, syncCardSubscription } from './card-sync';
import { getPlatformMp } from './platform-mp';
import { syncSubscriptionPayment, type SubscriptionSyncDeps } from './subscription-sync';

/** Tamanho máximo do corpo aceito pela rota (o MP manda poucas centenas de bytes). */
export const PLATFORM_WEBHOOK_MAX_BYTES = 64 * 1024;
const topicSchema = z.enum([
  'payment',
  'subscription_preapproval',
  'subscription_authorized_payment',
]);
type Topic = z.infer<typeof topicSchema>;
const DATA_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export type PlatformWebhookDeps = SubscriptionSyncDeps & {
  /** Só para testes: substitui o `MP_PLATFORM_WEBHOOK_SECRET` do ambiente. */
  secret?: string;
};

export type PlatformWebhookInput = { headers: Headers; url: string; bodyText: string };

function parseBody(bodyText: string): { dataId: string | null; topic: string | null } {
  try {
    const body: unknown = JSON.parse(bodyText);
    if (!body || typeof body !== 'object') return { dataId: null, topic: null };
    const b = body as { data?: { id?: unknown }; type?: unknown; topic?: unknown };
    const id = b.data?.id;
    const topic =
      typeof b.type === 'string' ? b.type : typeof b.topic === 'string' ? b.topic : null;
    return {
      dataId: typeof id === 'string' || typeof id === 'number' ? String(id) : null,
      topic,
    };
  } catch {
    return { dataId: null, topic: null };
  }
}

/** 401 só para assinatura ausente ou inválida (sem tocar no banco); todo o resto é 200. */
export async function handlePlatformWebhook(
  input: PlatformWebhookInput,
  deps: PlatformWebhookDeps = {},
): Promise<200 | 401> {
  const clock = deps.now ?? (() => new Date());
  let query: URLSearchParams;
  try {
    query = new URL(input.url).searchParams;
  } catch {
    query = new URLSearchParams();
  }
  const body = parseBody(input.bodyText);
  const dataId = query.get('data.id') ?? query.get('id') ?? body.dataId;
  const topic = query.get('type') ?? query.get('topic') ?? body.topic ?? '';

  const secret = deps.secret ?? process.env.MP_PLATFORM_WEBHOOK_SECRET?.trim();
  // Sem segredo configurado não há como conferir: recusa como assinatura inválida.
  if (!secret) return 401;
  const valid = verifyMpSignature({
    xSignature: input.headers.get('x-signature'),
    xRequestId: input.headers.get('x-request-id'),
    dataId,
    secret,
    now: clock(),
  });
  if (!valid) return 401;
  const parsedTopic = topicSchema.safeParse(topic);
  if (!parsedTopic.success || !dataId || !DATA_ID_RE.test(dataId)) return 200;

  try {
    await dispatch(parsedTopic.data, dataId, deps);
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'subscription.webhook_sync_failed',
        topic: parsedTopic.data,
        code:
          error instanceof MpError
            ? error.code
            : error instanceof Error
              ? error.name
              : 'UNEXPECTED',
      }),
    );
  }
  return 200;
}

/** Acha o hotel pelo id do objeto e chama a sincronização do tópico. Nada achado → sem ação. */
async function dispatch(topic: Topic, dataId: string, deps: PlatformWebhookDeps): Promise<void> {
  if (topic === 'payment') {
    const rows = await db.$queryRaw<{ tenant_id: string; id: string }[]>`
      select tenant_id::text as tenant_id, id::text as id
        from public.subscription_payment_lookup(${dataId})`;
    const found = rows[0];
    if (!found) return;
    // A lookup devolve só hotel e id: o método vem da linha, já no contexto do hotel.
    const row = await withTenant(found.tenant_id, (tx) =>
      tx.subscriptionPayment.findFirst({
        where: { id: found.id, tenantId: found.tenant_id },
        select: { method: true },
      }),
    );
    if (!row) return;
    await logFailure(found.tenant_id, () =>
      row.method === 'CARD_MP'
        ? syncCardPaymentReversal(found.tenant_id, found.id, deps)
        : syncSubscriptionPayment(found.tenant_id, found.id, deps),
    );
    return;
  }

  let preapprovalId = dataId;
  if (topic === 'subscription_authorized_payment') {
    const platform = deps.platform === undefined ? getPlatformMp() : deps.platform;
    if (!platform) return;
    let preapprovalOf: string;
    try {
      const ap = await platform.client.getAuthorizedPayment(platform.accessToken, dataId);
      preapprovalOf = ap.preapprovalId;
    } catch (error) {
      if (error instanceof MpError && error.code === 'NOT_FOUND') return;
      throw error;
    }
    if (!DATA_ID_RE.test(preapprovalOf)) return;
    preapprovalId = preapprovalOf;
  }

  const rows = await db.$queryRaw<{ tenant_id: string }[]>`
    select tenant_id::text as tenant_id
      from public.subscription_preapproval_lookup(${preapprovalId})`;
  const found = rows[0];
  if (!found) return;
  await logFailure(found.tenant_id, () =>
    topic === 'subscription_preapproval'
      ? syncCardSubscription(found.tenant_id, preapprovalId, deps)
      : syncAuthorizedPayment(found.tenant_id, dataId, deps),
  );
}

/** Falha de sincronização de um hotel: log só com ids e código, e a resposta continua 200. */
async function logFailure(tenantId: string, run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch (error) {
    const code =
      error instanceof MpError ? error.code : error instanceof Error ? error.name : 'UNEXPECTED';
    console.error(JSON.stringify({ event: 'subscription.webhook_sync_failed', tenantId, code }));
  }
}
