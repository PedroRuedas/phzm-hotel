import { createHmac, timingSafeEqual } from 'node:crypto';

const PREFIX = 'sha256=';
const HEX_64 = /^[0-9a-fA-F]{64}$/;

/**
 * Confere o `X-Hub-Signature-256` do webhook da Meta: `sha256=<hex>` com o HMAC-SHA256 do
 * **corpo cru** (os bytes como chegaram, antes de qualquer parse) e o segredo do app
 * (`WHATSAPP_APP_SECRET`). Pura, tempo constante, nunca lança: cabeçalho ausente, sem o
 * prefixo, com tamanho ou hex inválido, ou segredo vazio devolve `false`.
 */
export function verifyMetaSignature(
  rawBody: Uint8Array,
  header: string | null,
  secret: string,
): boolean {
  if (!header || !secret || !header.startsWith(PREFIX)) return false;
  const received = header.slice(PREFIX.length);
  if (!HEX_64.test(received)) return false;
  try {
    const expected = createHmac('sha256', secret).update(rawBody).digest();
    return timingSafeEqual(expected, Buffer.from(received, 'hex'));
  } catch {
    return false;
  }
}
