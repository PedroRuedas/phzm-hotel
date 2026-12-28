import { reviewRedirectUrl } from '@/modules/messages/review';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * Botão "Avaliar" do aviso pós-estadia (spec 5B §5.5.3): 302 para o link de avaliação do hotel.
 * Pública, sem dado pessoal. Avaliação desligada, sem link ou hotel desconhecido → 404 igual.
 */
export async function GET(
  _request: Request,
  ctx: { params: Promise<{ tenantSlug: string }> },
): Promise<Response> {
  const { tenantSlug } = await ctx.params;
  const url = await reviewRedirectUrl(tenantSlug);
  if (!url) {
    return new Response('Página não encontrada.', {
      status: 404,
      headers: { ...NO_STORE, 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
  return new Response(null, {
    status: 302,
    headers: { ...NO_STORE, Location: url, 'Referrer-Policy': 'no-referrer' },
  });
}
