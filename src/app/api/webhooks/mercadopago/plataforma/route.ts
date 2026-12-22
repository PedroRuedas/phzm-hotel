import {
  handlePlatformWebhook,
  PLATFORM_WEBHOOK_MAX_BYTES,
} from '@/modules/billing/platform-webhook';
import { readLimited } from '@/server/http/read-limited';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * Notificação do Mercado Pago da conta da plataforma (assinatura dos hotéis). Pública: a única
 * credencial é a assinatura `x-signature` (sem ela ou com ela errada → 401, sem ler o banco).
 * Corpo acima de 64 KB → 413. Id desconhecido, outro tópico ou MP fora do ar → 200, sem revelar
 * nada (ver `handlePlatformWebhook`).
 */
export async function POST(request: Request) {
  const body = await readLimited(request, PLATFORM_WEBHOOK_MAX_BYTES);
  if (body === null) return new Response(null, { status: 413, headers: NO_STORE });
  const bodyText = new TextDecoder().decode(body);
  const status = await handlePlatformWebhook({
    headers: request.headers,
    url: request.url,
    bodyText,
  });
  return new Response(null, { status, headers: NO_STORE });
}
