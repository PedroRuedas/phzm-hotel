import { exportReservationGuests } from '@/modules/guests/lgpd';
import { ForbiddenError, NotFoundError, UnauthorizedError } from '@/server/auth/errors';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * Baixa o JSON com os dados do hóspede da reserva e dos marcados (`?guest=<id>`, repetível),
 * só com `guests.export_delete`. Sem sessão volta para o login; sem a permissão, 403; código
 * ou hóspede desconhecido (ou de outro hotel), 404. Nenhuma recusa leva dados no corpo.
 */
export async function GET(
  request: Request,
  ctx: RouteContext<'/[tenantSlug]/reservas/[code]/dados'>,
): Promise<Response> {
  const { tenantSlug, code } = await ctx.params;
  const extra = new URL(request.url).searchParams.getAll('guest');
  try {
    const { code: canonical, data } = await exportReservationGuests(
      request.headers,
      tenantSlug,
      code,
      extra,
    );
    return new Response(JSON.stringify(data, null, 2), {
      headers: {
        ...NO_STORE,
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="dados-hospede-${canonical}.json"`,
      },
    });
  } catch (error) {
    if (error instanceof UnauthorizedError) {
      const back = `/${encodeURIComponent(tenantSlug)}/reservas/${encodeURIComponent(code)}`;
      return new Response(null, {
        status: 302,
        headers: { ...NO_STORE, Location: `/entrar?next=${encodeURIComponent(back)}` },
      });
    }
    if (error instanceof ForbiddenError) {
      return new Response('Sem permissão.', { status: 403, headers: NO_STORE });
    }
    if (error instanceof NotFoundError) {
      return new Response('Não encontrado.', { status: 404, headers: NO_STORE });
    }
    throw error;
  }
}
