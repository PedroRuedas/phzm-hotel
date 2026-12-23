import { readDeskDocument } from '@/modules/documents/documents';
import { documentErrorResponse, NO_STORE } from '@/modules/documents/respond';
import { assertSameOrigin } from '@/server/http/same-origin';

export const dynamic = 'force-dynamic';

/**
 * Mostra (imagem) ou baixa (PDF) o documento, só com `guests.view_documents`. Cada acesso fica
 * registrado. A imagem vai num documento `sandbox` sem nada além dela; o PDF sempre baixa,
 * porque abrir na origem do painel deixaria um PDF com script rodar aqui.
 */
export async function GET(
  request: Request,
  ctx: RouteContext<'/[tenantSlug]/reservas/[code]/documentos/[id]'>,
): Promise<Response> {
  try {
    assertSameOrigin(request);
    const { tenantSlug, code, id } = await ctx.params;
    const { mime, bytes } = await readDeskDocument({
      headers: request.headers,
      tenantSlug,
      code,
      documentId: id,
    });
    const common = {
      ...NO_STORE,
      'Content-Type': mime,
      'X-Content-Type-Options': 'nosniff',
    };
    const headers =
      mime === 'application/pdf'
        ? { ...common, 'Content-Disposition': 'attachment; filename="documento.pdf"' }
        : {
            ...common,
            'Content-Disposition': 'inline; filename="documento"',
            'Content-Security-Policy':
              "sandbox; default-src 'none'; img-src 'self'; style-src 'unsafe-inline'",
          };
    return new Response(new Blob([new Uint8Array(bytes)]), { headers });
  } catch (error) {
    return documentErrorResponse(error);
  }
}
