import { CalendarPlus, ChevronLeft, ChevronRight, Search } from 'lucide-react';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';
import { forbidden } from 'next/navigation';
import { z } from 'zod';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { formatBRL } from '@/lib/money';
import { searchReservations } from '@/modules/reservations/folio';
import { can } from '@/server/auth/permissions';
import { getTenantContext, hotelDisplayName } from '@/server/tenant-context';

import { StatusBadge } from '../mapa/bar-details';
import { balanceLabel, shortDate } from '../mapa/labels';

/** `?q=&pagina=`: valor inválido cai no padrão, nunca lança. */
const listQuery = z.object({
  q: z.string().trim().max(120).optional().catch(undefined),
  pagina: z.coerce.number().int().min(1).max(10_000).optional().catch(undefined),
});

function listHref(slug: string, q: string | undefined, page: number): string {
  const qs = new URLSearchParams();
  if (q) qs.set('q', q);
  if (page > 1) qs.set('pagina', String(page));
  const s = qs.toString();
  return `/painel/${slug}/reservas${s ? `?${s}` : ''}`;
}

export async function generateMetadata({
  params,
}: PageProps<'/painel/[tenantSlug]/reservas'>): Promise<Metadata> {
  const { tenantSlug } = await params;
  const ctx = await getTenantContext(tenantSlug);
  return { title: `Reservas · ${hotelDisplayName(ctx)}` };
}

/**
 * Reservas do hotel: as criadas por último primeiro, com busca por código ou nome do
 * hóspede e páginas de 20 (no banco). Cada item abre a ficha.
 */
export default async function ReservationsPage({
  params,
  searchParams,
}: PageProps<'/painel/[tenantSlug]/reservas'>) {
  const { tenantSlug } = await params;
  const ctx = await getTenantContext(tenantSlug);
  if (!can(ctx.role, 'frontdesk.operate')) forbidden();
  const query = listQuery.parse(await searchParams);
  const q = query.q || undefined;
  const list = await searchReservations(await headers(), tenantSlug, {
    q,
    page: query.pagina ?? 1,
  });

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-5 sm:flex-row sm:items-end sm:justify-between">
        <div className="flex flex-col gap-1.5">
          <h1 className="text-4xl font-semibold tracking-tight sm:text-5xl">Reservas</h1>
          <p className="text-base text-muted-foreground">
            As mais recentes primeiro. Busque pelo código ou pelo nome do hóspede.
          </p>
        </div>
        {can(ctx.role, 'reservations.write') ? (
          <Button asChild className="w-full sm:w-auto">
            <Link href={`/painel/${tenantSlug}/reservas/nova`}>
              <CalendarPlus aria-hidden="true" />
              Nova reserva
            </Link>
          </Button>
        ) : null}
      </header>

      <form role="search" action={`/painel/${tenantSlug}/reservas`} className="flex flex-col gap-2">
        <Label htmlFor="busca" className="text-foreground">
          Buscar reserva
        </Label>
        <div className="flex gap-2">
          <Input
            id="busca"
            name="q"
            type="search"
            defaultValue={q ?? ''}
            maxLength={120}
            autoComplete="off"
            placeholder="Ex.: K7M2QX ou Maria"
            className="min-w-0 flex-1"
          />
          <Button type="submit" variant="outline" size="icon" className="gap-2 sm:w-auto sm:px-5">
            <Search aria-hidden="true" />
            <span className="sr-only sm:not-sr-only">Buscar</span>
          </Button>
        </div>
      </form>

      {list.items.length === 0 ? (
        <section className="flex flex-col gap-2 rounded-2xl border border-dashed border-input/60 px-5 py-8 sm:px-8">
          <h2 className="text-2xl font-semibold tracking-tight">
            {q ? 'Nenhuma reserva encontrada' : 'Nenhuma reserva ainda'}
          </h2>
          <p className="max-w-xl text-base leading-relaxed text-muted-foreground">
            {q
              ? 'Confira o código (6 letras e números) ou tente parte do nome do hóspede.'
              : 'As reservas do balcão aparecem aqui assim que forem criadas, com o saldo de cada uma.'}
          </p>
        </section>
      ) : (
        <ul aria-label="Reservas" className="flex flex-col divide-y divide-border">
          {list.items.map((r) => (
            <li key={r.code}>
              <Link
                href={`/painel/${tenantSlug}/reservas/${r.code}`}
                className="flex min-h-11 flex-col gap-1.5 rounded-lg px-2 py-3.5 hover:bg-muted sm:flex-row sm:items-center sm:justify-between sm:gap-6"
              >
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="truncate font-medium">{r.guestName}</span>
                  <span className="text-sm text-muted-foreground tabular-nums">
                    {r.code}
                    {r.checkIn && r.checkOut
                      ? `, ${shortDate(r.checkIn)} a ${shortDate(r.checkOut)}`
                      : ''}
                  </span>
                </span>
                <span className="flex flex-wrap items-center gap-3 text-sm tabular-nums">
                  <StatusBadge status={r.status} />
                  <span>{formatBRL(r.total)}</span>
                  <span className="text-muted-foreground">{balanceLabel(r.balance)}</span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}

      {list.page > 1 || list.hasNext ? (
        <nav aria-label="Páginas" className="flex items-center justify-between gap-3">
          {list.page > 1 ? (
            <Button asChild variant="outline">
              <Link href={listHref(tenantSlug, q, list.page - 1)}>
                <ChevronLeft aria-hidden="true" />
                Anteriores
              </Link>
            </Button>
          ) : (
            <span />
          )}
          <span className="text-sm text-muted-foreground tabular-nums">Página {list.page}</span>
          {list.hasNext ? (
            <Button asChild variant="outline">
              <Link href={listHref(tenantSlug, q, list.page + 1)}>
                Próximas
                <ChevronRight aria-hidden="true" />
              </Link>
            </Button>
          ) : (
            <span />
          )}
        </nav>
      ) : null}
    </div>
  );
}
