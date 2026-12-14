import { serveIcalExport } from '@/modules/ical/export';
import { publicClientIpFrom } from '@/server/http/client-ip';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * Calendário público de um quarto (`/ical/<token>.ics`), que o hotel cola no Booking e no
 * Airbnb. Quem chama: qualquer um com o link. Sem dado pessoal; 60 pedidos por IP por
 * minuto; token desconhecido ou girado → 404 igual ao de inexistente.
 */
export async function GET(request: Request, ctx: { params: Promise<{ file: string }> }) {
  const { file } = await ctx.params;
  const result = await serveIcalExport(file, publicClientIpFrom(request.headers));
  if (result.status === 429) {
    return new Response('Muitas consultas. Tente de novo em instantes.', {
      status: 429,
      headers: { ...NO_STORE, 'Retry-After': String(result.retryAfterSeconds) },
    });
  }
  if (result.status === 404) {
    return new Response('Calendário não encontrado.', { status: 404, headers: NO_STORE });
  }
  return new Response(result.body, {
    headers: { ...NO_STORE, 'Content-Type': 'text/calendar; charset=utf-8' },
  });
}
