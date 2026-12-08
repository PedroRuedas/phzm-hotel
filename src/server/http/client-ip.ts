import { headers } from 'next/headers';

const MAX_LENGTH = 64;

function clean(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed.slice(0, MAX_LENGTH) : null;
}

/**
 * IP do cliente para os limites das páginas públicas (reserva pelo site). O cliente pode
 * mandar o próprio `x-forwarded-for` com itens inventados à esquerda, então vale:
 * 1. `x-real-ip`, que o proxy da plataforma define;
 * 2. senão, o item MAIS À DIREITA do `x-forwarded-for` (o que o proxy acrescentou);
 * 3. senão, `'unknown'`.
 * Sempre aparado e com no máximo 64 caracteres (vira parte da chave do limite).
 */
export function publicClientIpFrom(requestHeaders: Headers): string {
  const realIp = clean(requestHeaders.get('x-real-ip'));
  if (realIp) return realIp;
  const items = (requestHeaders.get('x-forwarded-for') ?? '')
    .split(',')
    .map((item) => clean(item))
    .filter((item): item is string => item !== null);
  return items.at(-1) ?? 'unknown';
}

/** `publicClientIpFrom` com os cabeçalhos do request atual (actions e route handlers). */
export async function publicClientIp(): Promise<string> {
  return publicClientIpFrom(await headers());
}
