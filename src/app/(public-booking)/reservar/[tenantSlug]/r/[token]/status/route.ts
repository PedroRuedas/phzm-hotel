import { getPublicReservationStatus } from '@/modules/booking/public-reservation-view';
import { publicClientIp } from '@/server/http/client-ip';
import { RateLimitedError } from '@/server/security/rate-limit';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * Status da reserva para o polling da página de pagamento: só `status`, `holdExpiresAt` e a
 * hora do servidor (`serverNow`).
 * Mesmo limite da busca (60 por IP por minuto); token alheio ou inexistente → 404.
 */
export async function GET(
  _request: Request,
  ctx: RouteContext<'/reservar/[tenantSlug]/r/[token]/status'>,
) {
  const { tenantSlug, token } = await ctx.params;
  try {
    const status = await getPublicReservationStatus(tenantSlug, token, await publicClientIp());
    if (!status) return Response.json({ error: 'not_found' }, { status: 404, headers: NO_STORE });
    // `serverNow`: a contagem regressiva corrige o relógio do navegador a cada consulta.
    return Response.json({ ...status, serverNow: new Date().toISOString() }, { headers: NO_STORE });
  } catch (error) {
    if (error instanceof RateLimitedError) {
      return Response.json(
        { error: 'rate_limited' },
        {
          status: 429,
          headers: { ...NO_STORE, 'Retry-After': String(error.retryAfterSeconds) },
        },
      );
    }
    throw error;
  }
}
