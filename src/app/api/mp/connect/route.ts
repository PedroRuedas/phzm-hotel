import { SubscriptionSuspendedError } from '@/modules/billing/gates';
import { MpNotConfiguredError, startConnect } from '@/modules/payments/connection';
import { ForbiddenError, NotFoundError, UnauthorizedError } from '@/server/auth/errors';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * Início do OAuth do Mercado Pago. Só uma sessão de dono do hotel (`payments.connect`) é
 * levada ao MP; qualquer outro chamador (sem sessão, outro papel, hotel inexistente) recebe
 * 403, sem dizer qual foi o motivo.
 */
export async function GET(request: Request): Promise<Response> {
  const slug = new URL(request.url).searchParams.get('slug') ?? '';
  try {
    const { authorizeUrl } = await startConnect(request.headers, slug);
    return new Response(null, { status: 302, headers: { ...NO_STORE, Location: authorizeUrl } });
  } catch (error) {
    if (
      error instanceof UnauthorizedError ||
      error instanceof ForbiddenError ||
      error instanceof NotFoundError
    ) {
      return new Response('Sem permissão.', { status: 403, headers: NO_STORE });
    }
    if (error instanceof SubscriptionSuspendedError) {
      return new Response(error.message, { status: 403, headers: NO_STORE });
    }
    if (error instanceof MpNotConfiguredError) {
      return new Response('Mercado Pago não configurado.', { status: 503, headers: NO_STORE });
    }
    throw error;
  }
}
