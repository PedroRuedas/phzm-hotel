import { z } from 'zod';

import {
  DocumentError,
  GUEST_DOCUMENT_KINDS,
  MAX_DOCUMENT_BYTES,
  uploadDeskDocument,
} from '@/modules/documents/documents';
import { documentErrorResponse, jsonResponse } from '@/modules/documents/respond';
import { readLimited } from '@/server/http/read-limited';
import { assertSameOrigin } from '@/server/http/same-origin';

export const dynamic = 'force-dynamic';

const query = z.object({
  guest: z.uuid(),
  kind: z.enum(GUEST_DOCUMENT_KINDS),
  consent: z.literal('1'),
});

/** Primeira recusa da query: consentimento (400), hóspede (404) ou tipo do documento (400). */
function queryError(error: z.ZodError): Response {
  const fields = new Set(error.issues.map((issue) => String(issue.path[0])));
  if (fields.has('consent')) return documentErrorResponse(new DocumentError('CONSENT'));
  if (fields.has('guest')) return documentErrorResponse(new DocumentError('NOT_FOUND'));
  return jsonResponse({ ok: false, error: 'Escolha o tipo do documento.' }, 400);
}

/**
 * A recepção anexa a foto do documento de um hóspede da reserva:
 * `POST ?guest=<id>&kind=<KIND>&consent=1`, corpo com os bytes crus do arquivo e o
 * `Content-Type` dele. Responde `{ ok: true, documentId }` ou `{ ok: false, error }`.
 */
export async function POST(
  request: Request,
  ctx: RouteContext<'/[tenantSlug]/reservas/[code]/documentos'>,
): Promise<Response> {
  try {
    assertSameOrigin(request);
    const { tenantSlug, code } = await ctx.params;
    const params = query.safeParse(Object.fromEntries(new URL(request.url).searchParams));
    if (!params.success) return queryError(params.error);
    const bytes = await readLimited(request, MAX_DOCUMENT_BYTES);
    if (!bytes) throw new DocumentError('TOO_LARGE');
    const { documentId } = await uploadDeskDocument({
      headers: request.headers,
      tenantSlug,
      code,
      guestId: params.data.guest,
      kind: params.data.kind,
      consent: true,
      contentType: request.headers.get('content-type') ?? '',
      bytes,
    });
    return jsonResponse({ ok: true, documentId });
  } catch (error) {
    return documentErrorResponse(error);
  }
}
