import { addDays, todayIn } from '@/lib/dates';
import { indicatorsCsv } from '@/modules/dashboard/csv';
import { resolvePeriod } from '@/modules/dashboard/kpis';
import { loadKpiDataset } from '@/modules/dashboard/load';
import { ForbiddenError, NotFoundError, UnauthorizedError } from '@/server/auth/errors';
import { requireMembership } from '@/server/auth/session';
import { withTenant } from '@/server/db/tenant';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

export async function GET(
  request: Request,
  ctx: RouteContext<'/[tenantSlug]/indicadores/exportar'>,
): Promise<Response> {
  const { tenantSlug } = await ctx.params;
  try {
    const { tenantId } = await requireMembership(request.headers, tenantSlug, 'finance.view', {
      allowWhenSuspended: true,
    });
    const { timezone } = await withTenant(tenantId, (tx) =>
      tx.tenant.findUniqueOrThrow({
        where: { id: tenantId },
        select: { timezone: true },
      }),
    );
    const now = new Date();
    const query = Object.fromEntries(new URL(request.url).searchParams);
    const period = resolvePeriod(query, todayIn(timezone, now));
    if (period.error) return new Response(period.error, { status: 400, headers: NO_STORE });
    const dataset = await loadKpiDataset(request.headers, tenantSlug, period, now);
    return new Response(indicatorsCsv(dataset), {
      headers: {
        ...NO_STORE,
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="indicadores-${period.from}-${addDays(period.to, -1)}.csv"`,
      },
    });
  } catch (error) {
    if (error instanceof UnauthorizedError)
      return new Response(null, { status: 401, headers: NO_STORE });
    if (error instanceof ForbiddenError)
      return new Response(null, { status: 403, headers: NO_STORE });
    if (error instanceof NotFoundError)
      return new Response(null, { status: 404, headers: NO_STORE });
    throw error;
  }
}
