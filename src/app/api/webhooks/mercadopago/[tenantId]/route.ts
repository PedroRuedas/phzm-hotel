import { handleMpWebhook, WEBHOOK_MAX_BYTES } from '@/modules/payments/webhook';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

/** Lê o corpo até `max` bytes; acima disso para de ler e devolve `null`. */
async function readLimited(request: Request, max: number): Promise<string | null> {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) return null;
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Notificação do Mercado Pago para um hotel. Pública: quem chama é o MP, e a única
 * credencial é a assinatura `x-signature` (sem ela ou com ela errada → 401, sem gravar nada).
 * Corpo acima de 64 KB → 413. Hotel desconhecido ou malformado, pagamento de outro hotel,
 * tópico ignorado ou MP fora do ar → 200, sem revelar nada (ver `handleMpWebhook`).
 */
export async function POST(
  request: Request,
  ctx: RouteContext<'/api/webhooks/mercadopago/[tenantId]'>,
) {
  const { tenantId } = await ctx.params;
  const bodyText = await readLimited(request, WEBHOOK_MAX_BYTES);
  if (bodyText === null) return new Response(null, { status: 413, headers: NO_STORE });

  const status = await handleMpWebhook({
    tenantId,
    headers: request.headers,
    url: request.url,
    bodyText,
  });
  return new Response(null, { status, headers: NO_STORE });
}
