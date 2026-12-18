/**
 * Webhook do Mercado Pago da plataforma (`POST /api/webhooks/mercadopago/plataforma`), público.
 *
 * O corpo nunca é confiável: ele só diz QUAL pagamento conferir. A assinatura (`x-signature`,
 * HMAC com `MP_PLATFORM_WEBHOOK_SECRET`) é exigida antes de qualquer leitura do banco. O hotel e
 * a cobrança vêm de `subscription_payment_lookup` (SECURITY DEFINER, D9); o status vem de
 * `syncSubscriptionPayment`, que reconsulta o MP com o token da plataforma, em `withTenant`.
 *
 * Depois de uma assinatura válida a resposta é sempre 200, mesmo para id desconhecido ou MP fora
 * do ar (não vira oráculo): a varredura do worker termina o que faltar.
 */
import { verifyMpSignature } from '@/modules/payments/mp/signature';
import { db } from '@/server/db/client';

import { syncSubscriptionPayment, type SubscriptionSyncDeps } from './subscription-sync';

/** Tamanho máximo do corpo aceito pela rota (o MP manda poucas centenas de bytes). */
export const PLATFORM_WEBHOOK_MAX_BYTES = 64 * 1024;
const PAYMENT_TOPIC = 'payment';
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
  if (topic !== PAYMENT_TOPIC || !dataId || !DATA_ID_RE.test(dataId)) return 200;

  const rows = await db.$queryRaw<{ tenant_id: string; id: string }[]>`
    select tenant_id::text as tenant_id, id::text as id
      from public.subscription_payment_lookup(${dataId})`;
  const found = rows[0];
  if (!found) return 200;

  try {
    await syncSubscriptionPayment(found.tenant_id, found.id, deps);
  } catch (error) {
    const code = error instanceof Error ? error.name : 'UNEXPECTED';
    console.error(
      JSON.stringify({
        event: 'subscription.webhook_sync_failed',
        tenantId: found.tenant_id,
        code,
      }),
    );
  }
  return 200;
}
