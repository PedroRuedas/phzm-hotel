import { handleMpWebhook, WEBHOOK_MAX_BYTES } from '@/modules/payments/webhook';
import { readLimited } from '@/server/http/read-limited';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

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
  const body = await readLimited(request, WEBHOOK_MAX_BYTES);
  if (body === null) return new Response(null, { status: 413, headers: NO_STORE });
  const bodyText = new TextDecoder().decode(body);

  const status = await handleMpWebhook({
    tenantId,
    headers: request.headers,
    url: request.url,
    bodyText,
  });
  return new Response(null, { status, headers: NO_STORE });
}
