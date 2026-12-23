import { getEnv } from '@/env';
import { UnauthorizedError } from '@/server/auth/errors';
import { requireSession } from '@/server/auth/session';
import {
  completeConnect,
  ConnectError,
  type ConnectErrorReason,
} from '@/modules/payments/connection';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

const ERRO: Record<Exclude<ConnectErrorReason, 'state'>, string> = {
  session: 'sessao',
  denied: 'negado',
  forbidden: 'permissao',
  suspended: 'suspenso',
  mp: 'mercado-pago',
};

function back(slug: string, query: string): Response {
  const base = getEnv().APP_URL.replace(/\/+$/, '');
  return new Response(null, {
    status: 303,
    headers: {
      ...NO_STORE,
      Location: `${base}/${encodeURIComponent(slug)}/configuracoes/pagamentos?${query}`,
    },
  });
}

/**
 * Retorno do OAuth do Mercado Pago. Aberto a qualquer um, mas só faz algo com um `state`
 * válido, não usado e no prazo, cujo usuário ainda é dono do hotel e é o mesmo da sessão do
 * request, quando há sessão. Sem `state` válido: 400
 * (não se sabe o hotel). Com o hotel conhecido, volta para a tela de Pagamentos com o motivo.
 */
export async function GET(request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams;
  // `error` (ex.: access_denied): o dono recusou no MP; consome o state assim mesmo.
  const code = params.get('error') ? null : params.get('code');
  // Com sessão, ela precisa ser de quem iniciou (CSRF de vinculação). Sem sessão, o state
  // basta: o cookie pode não voltar do MP em alguns navegadores.
  let sessionUserId: string | null = null;
  try {
    sessionUserId = (await requireSession(request.headers)).userId;
  } catch (error) {
    if (!(error instanceof UnauthorizedError)) throw error;
  }
  try {
    const { tenantSlug } = await completeConnect({
      state: params.get('state'),
      code,
      sessionUserId,
    });
    return back(tenantSlug, 'conectado=1');
  } catch (error) {
    if (error instanceof ConnectError) {
      if (error.reason === 'state' || !error.tenantSlug) {
        return new Response('Link de conexão inválido ou expirado. Comece de novo.', {
          status: 400,
          headers: NO_STORE,
        });
      }
      return back(error.tenantSlug, `erro=${ERRO[error.reason]}`);
    }
    throw error;
  }
}
