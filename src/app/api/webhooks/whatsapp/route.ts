import {
  handleWhatsappWebhook,
  verifyWebhookToken,
  WHATSAPP_WEBHOOK_MAX_BYTES,
} from '@/modules/whatsapp/webhook';
import { readLimited } from '@/server/http/read-limited';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
/** O `hub.challenge` da Meta é um número curto; acima disso não é a Meta. */
const MAX_CHALLENGE = 256;

/**
 * Verificação do webhook pela Meta (spec 5B §5.5.6): `hub.mode=subscribe` e `hub.verify_token`
 * igual a `WHATSAPP_VERIFY_TOKEN` → 200 com o `hub.challenge` em texto puro; senão 403.
 */
export function GET(request: Request): Response {
  const params = new URL(request.url).searchParams;
  const challenge = params.get('hub.challenge');
  const valid =
    params.get('hub.mode') === 'subscribe' &&
    verifyWebhookToken(params.get('hub.verify_token')) &&
    !!challenge &&
    challenge.length <= MAX_CHALLENGE;
  if (!valid) return new Response(null, { status: 403, headers: NO_STORE });
  return new Response(challenge, {
    status: 200,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', ...NO_STORE },
  });
}

/**
 * Notificações da Meta: status de entrega e mensagens recebidas. Pública: a única credencial é
 * o `X-Hub-Signature-256` do corpo cru (inválido → 401, sem ler o banco). Corpo acima de 4 MB →
 * 413. Depois da assinatura, sempre 200 (ver `handleWhatsappWebhook`).
 */
export async function POST(request: Request): Promise<Response> {
  const rawBody = await readLimited(request, WHATSAPP_WEBHOOK_MAX_BYTES);
  if (rawBody === null) return new Response(null, { status: 413, headers: NO_STORE });
  const { status } = await handleWhatsappWebhook({
    rawBody,
    signature: request.headers.get('x-hub-signature-256'),
  });
  return new Response(null, { status, headers: NO_STORE });
}
