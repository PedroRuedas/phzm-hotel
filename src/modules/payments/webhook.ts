/**
 * Webhook do Mercado Pago de um hotel (`POST /api/webhooks/mercadopago/<tenantId>`), público.
 *
 * O corpo nunca é confiável: ele só diz QUAL pagamento conferir. A assinatura (`x-signature`,
 * HMAC com `MP_WEBHOOK_SECRET`) é exigida antes de qualquer gravação; o status vem de
 * `syncMpPayment`, que consulta o MP com o token do hotel da URL e só acha pagamentos desse
 * hotel. Por isso a URL de um hotel com o id de pagamento de outro não muda nada.
 *
 * Depois de uma assinatura válida a resposta é sempre 200, mesmo para hotel ou pagamento
 * desconhecido (não vira oráculo). Cada notificação vira uma linha em `webhook_event` (única
 * por hotel + `x-request-id` + id); a sincronização roda na hora, com prazo de 5 s, e o que
 * falhar ou estourar o prazo fica pendente para a varredura do worker (`sweep.ts`).
 */
import { getEnv } from '@/env';
import { withTenant } from '@/server/db/tenant';

import { MpError } from './mp/client';
import { verifyMpSignature } from './mp/signature';
import { syncMpPayment, type SyncDeps } from './sync';

/** Tamanho máximo do corpo aceito pela rota (o MP manda poucas centenas de bytes). */
export const WEBHOOK_MAX_BYTES = 64 * 1024;
/** Prazo da sincronização feita na hora; depois disso a varredura termina o trabalho. */
const INLINE_BUDGET_MS = 5_000;
/** Tópico que o app processa; os outros são guardados e ignorados. */
const PAYMENT_TOPIC = 'payment';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Ids do MP: numéricos, mas o manifest aceita alfanuméricos; nada além disso entra no banco. */
const DATA_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export type WebhookDeps = SyncDeps & {
  /** Só para testes: substitui o `MP_WEBHOOK_SECRET` do ambiente. */
  secret?: string;
  /** Só para testes: prazo da sincronização na hora. */
  budgetMs?: number;
};

export type WebhookInput = {
  tenantId: string;
  headers: Headers;
  /** URL completa do request (query `data.id`, `type`/`topic`). */
  url: string;
  bodyText: string;
};

class SyncTimeoutError extends Error {
  constructor() {
    super('Sincronização do webhook passou do prazo.');
    this.name = 'SyncTimeoutError';
  }
}

/** Código curto para `last_error`: nunca a mensagem do MP, o token ou o corpo. */
export function errorCode(error: unknown): string {
  if (error instanceof MpError) return error.code;
  if (error instanceof SyncTimeoutError) return 'TIMEOUT';
  return 'UNEXPECTED';
}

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

/** Roda `work` com prazo; ao estourar, rejeita (o trabalho continua e termina sozinho). */
async function withBudget<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new SyncTimeoutError()), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
    // Se o prazo venceu, o erro tardio do trabalho não pode virar "unhandled rejection".
    work.catch(() => undefined);
  }
}

/**
 * Trata uma notificação. 401 só para assinatura ausente ou inválida (sem tocar no banco);
 * todo o resto é 200. Erro de banco ao guardar o evento sobe (a rota responde 500 e o MP
 * tenta de novo).
 */
export async function handleMpWebhook(
  input: WebhookInput,
  deps: WebhookDeps = {},
): Promise<200 | 401> {
  const clock = deps.now ?? (() => new Date());
  // Hotel malformado: nada a fazer, e nada a revelar.
  if (!UUID_RE.test(input.tenantId)) return 200;

  let query: URLSearchParams;
  try {
    query = new URL(input.url).searchParams;
  } catch {
    query = new URLSearchParams();
  }
  const body = parseBody(input.bodyText);
  const dataId = query.get('data.id') ?? query.get('id') ?? body.dataId;
  const topic = query.get('type') ?? query.get('topic') ?? body.topic ?? '';

  const secret = deps.secret ?? getEnv().MP_WEBHOOK_SECRET;
  // Sem segredo configurado não há como conferir: recusa como assinatura inválida.
  if (!secret) return 401;
  const requestId = input.headers.get('x-request-id');
  const valid = verifyMpSignature({
    xSignature: input.headers.get('x-signature'),
    xRequestId: requestId,
    dataId,
    secret,
    now: clock(),
  });
  if (!valid) return 401;
  if (!dataId || !DATA_ID_RE.test(dataId)) return 200;

  const tenantId = input.tenantId;
  const isPayment = topic === PAYMENT_TOPIC;
  const stored = await withTenant(tenantId, async (tx) => {
    // Hotel inexistente: a FK recusaria o evento; responde 200 igual, sem gravar.
    const tenant = await tx.tenant.findFirst({ where: { id: tenantId }, select: { id: true } });
    if (!tenant) return null;
    const key = { tenantId, provider: 'mercadopago', requestId: requestId ?? '', dataId };
    await tx.webhookEvent.createMany({
      data: [
        {
          ...key,
          topic: topic.slice(0, 64),
          // Tópico que não é de pagamento: guardado e já dado por tratado.
          processedAt: isPayment ? null : clock(),
        },
      ],
      skipDuplicates: true,
    });
    return tx.webhookEvent.findFirst({
      where: key,
      select: { id: true, processedAt: true },
    });
  });
  // Hotel desconhecido, outro tópico ou notificação repetida já tratada.
  if (!stored || !isPayment || stored.processedAt) return 200;

  let lastError: string | null = null;
  try {
    await withBudget(syncMpPayment(tenantId, dataId, deps), deps.budgetMs ?? INLINE_BUDGET_MS);
  } catch (error) {
    lastError = errorCode(error);
    console.error(
      JSON.stringify({ event: 'payments.webhook_sync_failed', tenantId, code: lastError }),
    );
  }

  await withTenant(tenantId, (tx) =>
    tx.webhookEvent.updateMany({
      where: { id: stored.id, tenantId, processedAt: null },
      data: {
        attempts: { increment: 1 },
        ...(lastError ? { lastError } : { processedAt: clock(), lastError: null }),
      },
    }),
  );
  return 200;
}
