import { createHmac, timingSafeEqual } from 'node:crypto';

export type VerifyMpSignatureInput = {
  xSignature: string | null | undefined;
  xRequestId: string | null | undefined;
  /** Query param `data.id` da notificação. */
  dataId: string | null | undefined;
  secret: string;
  now: Date;
  /** Janela aceita entre o `ts` assinado e `now`, nos dois sentidos. Padrão: 5 minutos. */
  toleranceMs?: number;
};

function parseSignature(header: string): { ts: string; v1: string } | null {
  let ts: string | undefined;
  let v1: string | undefined;
  for (const part of header.split(',')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const key = part.slice(0, i).trim();
    const value = part.slice(i + 1).trim();
    if (key === 'ts') ts = value;
    else if (key === 'v1') v1 = value;
  }
  return ts && v1 ? { ts, v1 } : null;
}

/**
 * Confere o `x-signature` do webhook do Mercado Pago: HMAC-SHA256 (hex) do manifest
 * `id:<data.id>;request-id:<x-request-id>;ts:<ts>;`, sem as partes ausentes. Nunca lança; qualquer
 * dado ausente, malformado, fora da janela ou com assinatura diferente devolve `false`.
 */
export function verifyMpSignature(i: VerifyMpSignatureInput): boolean {
  if (!i.xSignature) return false;
  const parsed = parseSignature(i.xSignature);
  if (!parsed || !/^\d+$/.test(parsed.ts)) return false;

  const tolerance = i.toleranceMs ?? 300_000;
  const tsNum = Number(parsed.ts);
  const tsMs = tsNum < 1e12 ? tsNum * 1000 : tsNum;
  if (Math.abs(i.now.getTime() - tsMs) > tolerance) return false;

  let manifest = '';
  // Ids alfanuméricos chegam em minúsculas no manifest (docs do MP); ids de pagamento são numéricos.
  if (i.dataId) manifest += `id:${i.dataId.toLowerCase()};`;
  if (i.xRequestId) manifest += `request-id:${i.xRequestId};`;
  manifest += `ts:${parsed.ts};`;

  const expected = createHmac('sha256', i.secret).update(manifest).digest();
  if (!/^[0-9a-fA-F]+$/.test(parsed.v1) || parsed.v1.length !== expected.length * 2) return false;
  return timingSafeEqual(expected, Buffer.from(parsed.v1, 'hex'));
}
