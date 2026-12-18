import {
  handlePlatformWebhook,
  PLATFORM_WEBHOOK_MAX_BYTES,
} from '@/modules/billing/platform-webhook';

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
 * Notificação do Mercado Pago da conta da plataforma (assinatura dos hotéis). Pública: a única
 * credencial é a assinatura `x-signature` (sem ela ou com ela errada → 401, sem ler o banco).
 * Corpo acima de 64 KB → 413. Id desconhecido, outro tópico ou MP fora do ar → 200, sem revelar
 * nada (ver `handlePlatformWebhook`).
 */
export async function POST(request: Request) {
  const bodyText = await readLimited(request, PLATFORM_WEBHOOK_MAX_BYTES);
  if (bodyText === null) return new Response(null, { status: 413, headers: NO_STORE });
  const status = await handlePlatformWebhook({
    headers: request.headers,
    url: request.url,
    bodyText,
  });
  return new Response(null, { status, headers: NO_STORE });
}
