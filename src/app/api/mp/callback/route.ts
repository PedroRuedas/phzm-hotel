import { getEnv } from '@/env';
import {
  completeConnect,
  ConnectError,
  type ConnectErrorReason,
} from '@/modules/payments/connection';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

const ERRO: Record<Exclude<ConnectErrorReason, 'state'>, string> = {
  denied: 'negado',
  forbidden: 'permissao',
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
 * válido, não usado e no prazo, cujo usuário ainda é dono do hotel. Sem `state` válido: 400
 * (não se sabe o hotel). Com o hotel conhecido, volta para a tela de Pagamentos com o motivo.
 */
export async function GET(request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams;
  // `error` (ex.: access_denied): o dono recusou no MP; consome o state assim mesmo.
  const code = params.get('error') ? null : params.get('code');
  try {
    const { tenantSlug } = await completeConnect({ state: params.get('state'), code });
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
