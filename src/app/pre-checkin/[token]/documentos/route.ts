import { z } from 'zod';

import {
  DocumentError,
  GUEST_DOCUMENT_KINDS,
  MAX_DOCUMENT_BYTES,
} from '@/modules/documents/documents';
import { documentErrorResponse, jsonResponse } from '@/modules/documents/respond';
import { uploadPrecheckinDocument } from '@/modules/guests/precheckin';
import { NotFoundError } from '@/server/auth/errors';
import { publicClientIpFrom } from '@/server/http/client-ip';
import { readLimited } from '@/server/http/read-limited';
import { assertSameOrigin } from '@/server/http/same-origin';

export const dynamic = 'force-dynamic';

/** O mesmo texto para link desconhecido, vencido, trocado ou já enviado: não revela qual. */
const LINK_GONE = 'Este link não vale mais. Peça um novo à recepção do hotel.';

const query = z.object({
  // O teto real é a capacidade da reserva, conferida no serviço.
  slot: z
    .string()
    .regex(/^\d{1,2}$/)
    .transform(Number),
  kind: z.enum(GUEST_DOCUMENT_KINDS),
  consent: z.literal('1'),
  companionAuthorized: z.literal('1').optional(),
});

/** Primeira recusa da query: consentimento, slot ou tipo do documento (todas 400). */
function queryError(error: z.ZodError): Response {
  const fields = new Set(error.issues.map((issue) => String(issue.path[0])));
  if (fields.has('consent')) return documentErrorResponse(new DocumentError('CONSENT'));
  if (fields.has('companionAuthorized')) {
    return documentErrorResponse(new DocumentError('COMPANION_CONSENT'));
  }
  if (fields.has('slot')) return documentErrorResponse(new DocumentError('SLOT'));
  return jsonResponse({ ok: false, error: 'Escolha o tipo do documento.' }, 400);
}

/**
 * O hóspede anexa a foto de um documento pelo link do pré-check-in (spec 5B §5.1.3):
 * `POST ?slot=<n>&kind=<KIND>&consent=1[&companionAuthorized=1]`, corpo com os bytes crus do
 * arquivo e o `Content-Type` dele. Sem sessão: o token do link é a credencial. Responde
 * `{ ok: true, documentId }` ou `{ ok: false, error }`.
 */
export async function POST(
  request: Request,
  ctx: RouteContext<'/pre-checkin/[token]/documentos'>,
): Promise<Response> {
  try {
    assertSameOrigin(request);
    const { token } = await ctx.params;
    const params = query.safeParse(Object.fromEntries(new URL(request.url).searchParams));
    if (!params.success) return queryError(params.error);
    const bytes = await readLimited(request, MAX_DOCUMENT_BYTES);
    if (!bytes) throw new DocumentError('TOO_LARGE');
    const { documentId } = await uploadPrecheckinDocument({
      token,
      slot: params.data.slot,
      kind: params.data.kind,
      consent: true,
      companionAuthorized: params.data.companionAuthorized === '1',
      contentType: request.headers.get('content-type') ?? '',
      bytes,
      ip: publicClientIpFrom(request.headers),
    });
    return jsonResponse({ ok: true, documentId });
  } catch (error) {
    if (error instanceof NotFoundError) {
      return jsonResponse({ ok: false, error: LINK_GONE }, 404);
    }
    return documentErrorResponse(error);
  }
}
