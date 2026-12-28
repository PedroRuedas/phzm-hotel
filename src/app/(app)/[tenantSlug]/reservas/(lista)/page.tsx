import { CalendarPlus, Check, ChevronLeft, ChevronRight, HandCoins, Search } from 'lucide-react';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';
import { forbidden } from 'next/navigation';
import { z } from 'zod';

import { redirectIfTermsPending } from '@/app/(app)/[tenantSlug]/_lib/terms-gate';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { formatBRL } from '@/lib/money';
import { searchReservations } from '@/modules/reservations/folio';
import { listRefundableOrphans, listPendingRefunds } from '@/modules/reservations/refunds';
import { can } from '@/server/auth/permissions';
import { getTenantContext, hotelDisplayName } from '@/server/tenant-context';

import { StatusBadge } from '../../mapa/bar-details';
import { balanceLabel, nothingOwed, shortDate } from '../../mapa/labels';
import { dateTimeIn, refundBasisLabel } from '../_lib/labels';

/** `?q=&pagina=&sinal=1&pendencia=1&movimento=chegando`: valor inválido cai no padrão, nunca lança. */
const listQuery = z.object({
  q: z.string().trim().max(120).optional().catch(undefined),
  pagina: z.coerce.number().int().min(1).max(10_000).optional().catch(undefined),
  sinal: z.literal('1').optional().catch(undefined),
  pendencia: z.literal('1').optional().catch(undefined),
  movimento: z.enum(['chegando', 'hospedadas', 'saindo']).optional().catch(undefined),
});

/** Filtros operacionais e financeiros combináveis. */
type MovementFilter = z.infer<typeof listQuery>['movimento'];
type ListFilter = 'sinal' | 'pendencia' | null;

function listHref(
  slug: string,
  q: string | undefined,
  page: number,
  filter: ListFilter = null,
  movement?: MovementFilter,
): string {
  const qs = new URLSearchParams();
  if (q) qs.set('q', q);
  if (filter) qs.set(filter, '1');
  if (movement) qs.set('movimento', movement);
  if (page > 1) qs.set('pagina', String(page));
  const s = qs.toString();
  return `/${slug}/reservas${s ? `?${s}` : ''}`;
}

export async function generateMetadata({
  params,
}: PageProps<'/[tenantSlug]/reservas'>): Promise<Metadata> {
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
}: PageProps<'/[tenantSlug]/reservas'>) {
  const { tenantSlug } = await params;
  const ctx = await getTenantContext(tenantSlug);
  await redirectIfTermsPending(ctx);
  if (!can(ctx.role, 'frontdesk.operate')) forbidden();
  const query = listQuery.parse(await searchParams);
  const q = query.q || undefined;
  const filter: ListFilter =
    query.sinal === '1' ? 'sinal' : query.pendencia === '1' ? 'pendencia' : null;
  const movement = query.movimento;
  const sinal = filter === 'sinal';
  const pendencia = filter === 'pendencia';
  const requestHeaders = await headers();
  const list = await searchReservations(requestHeaders, tenantSlug, {
    q,
    awaitingDeposit: sinal,
    pending: pendencia,
    movement,
    page: query.pagina ?? 1,
  });
  // Só quem aprova vê a fila de reembolsos pedidos pela Recepção.
  const [refunds, orphans] = can(ctx.role, 'refunds.approve')
    ? await Promise.all([
        listPendingRefunds(requestHeaders, tenantSlug),
        listRefundableOrphans(requestHeaders, tenantSlug),
      ])
    : [
        { items: [], total: 0 },
        { items: [], timezone: ctx.tenant.timezone },
      ];
  const orphanCount = orphans.items.length;
  const filters = [
    { label: 'Todas', href: listHref(tenantSlug, q, 1, null, movement), active: filter === null },
    {
      label: 'Aguardando sinal',
      href: listHref(tenantSlug, q, 1, 'sinal', movement),
      active: sinal,
    },
    {
      label: 'Com pendência',
      href: listHref(tenantSlug, q, 1, 'pendencia', movement),
      active: pendencia,
    },
  ];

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
            <Link href={`/${tenantSlug}/reservas/nova`}>
              <CalendarPlus aria-hidden="true" />
              Nova reserva
            </Link>
          </Button>
        ) : null}
      </header>

      {orphanCount > 0 ? (
        <section
          aria-labelledby="pix-orfaos"
          className="flex flex-col gap-3 rounded-2xl border border-warning bg-warning-soft px-4 py-4 sm:px-5"
        >
          <h2 id="pix-orfaos" className="flex items-center gap-2 text-lg font-semibold">
            <HandCoins aria-hidden="true" className="size-5" /> Pix sem quarto ({orphanCount})
          </h2>
          <p className="text-sm text-muted-foreground">
            Abra a ficha para conferir o pagamento e decidir sobre o estorno.
          </p>
          <ul className="divide-y divide-warning/40">
            {orphans.items.map((p) => (
              <li key={p.paymentId}>
                <Link
                  href={`/${tenantSlug}/reservas/${p.code}#pagamentos`}
                  className="flex min-h-11 flex-wrap items-center justify-between gap-3 rounded-lg px-1 py-2.5 hover:bg-background/60"
                >
                  <span className="flex flex-col">
                    <span className="font-medium">
                      Reserva {p.code} · Pix …{p.paymentId.slice(-8)}
                    </span>
                    <span className="text-sm text-muted-foreground">
                      {dateTimeIn(p.date, orphans.timezone)}
                    </span>
                  </span>
                  <span className="flex items-center gap-2 font-semibold tabular-nums">
                    {formatBRL(p.amount)} <ChevronRight aria-hidden="true" className="size-4" />
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {refunds.total > 0 ? (
        <section
          aria-labelledby="reembolsos"
          className="flex flex-col gap-3 rounded-2xl border border-warning bg-warning-soft px-4 py-4 sm:px-5"
        >
          <h2
            id="reembolsos"
            className="flex items-center gap-2 text-lg font-semibold tracking-tight"
          >
            <HandCoins aria-hidden="true" className="size-5" />
            Reembolsos a aprovar
            <span className="rounded-full bg-background px-2.5 py-0.5 text-sm font-semibold tabular-nums">
              {refunds.total}
            </span>
          </h2>
          <p className="text-sm text-muted-foreground">
            A recepção cancelou estas reservas e pediu o reembolso. Abra cada uma para aprovar ou
            recusar.
            {refunds.total > refunds.items.length
              ? ` Aqui estão os ${refunds.items.length} mais antigos.`
              : ''}
          </p>
          <ul className="flex flex-col divide-y divide-warning/40">
            {refunds.items.map((r) => (
              <li key={r.requestId}>
                <Link
                  href={`/${tenantSlug}/reservas/${r.code}`}
                  className="flex min-h-11 items-center justify-between gap-4 rounded-lg px-1 py-2.5 hover:bg-background/60"
                >
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate font-medium">{r.guestName}</span>
                    <span className="text-sm text-muted-foreground tabular-nums">
                      {r.code}, {refundBasisLabel(r)}
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-2 text-sm font-semibold tabular-nums">
                    {formatBRL(r.amount)}
                    <ChevronRight aria-hidden="true" className="size-4" />
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <form
        key={q ?? ''}
        role="search"
        action={`/${tenantSlug}/reservas`}
        className="flex flex-col gap-2"
      >
        {filter ? <input type="hidden" name={filter} value="1" /> : null}
        {movement ? <input type="hidden" name="movimento" value={movement} /> : null}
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
        {q ? (
          <Link
            className="inline-flex min-h-11 w-fit items-center text-sm text-primary underline underline-offset-4"
            href={listHref(tenantSlug, undefined, 1, filter, movement)}
          >
            Limpar busca
          </Link>
        ) : null}
      </form>

      <nav aria-label="Filtrar reservas" className="flex flex-wrap gap-2">
        {filters.map((f) => (
          <Button
            key={f.label}
            asChild
            variant={f.active ? 'secondary' : 'outline'}
            className="min-h-11"
          >
            <Link href={f.href} aria-current={f.active ? 'page' : undefined}>
              {f.active ? <Check aria-hidden="true" /> : null}
              {f.label}
            </Link>
          </Button>
        ))}
      </nav>

      <nav aria-label="Filtros operacionais" className="flex flex-wrap gap-2">
        {(
          [
            ['chegando', 'Chegando hoje'],
            ['hospedadas', 'Hospedadas'],
            ['saindo', 'Saindo hoje'],
          ] as const
        ).map(([value, label]) => (
          <Button
            key={value}
            asChild
            variant={movement === value ? 'secondary' : 'outline'}
            className="min-h-11"
          >
            <Link
              href={listHref(tenantSlug, q, 1, filter, movement === value ? undefined : value)}
              aria-current={movement === value ? 'page' : undefined}
            >
              {movement === value ? <Check aria-hidden="true" /> : null}
              {label}
            </Link>
          </Button>
        ))}
      </nav>

      {list.items.length === 0 ? (
        <section className="flex flex-col gap-2 rounded-2xl border border-dashed border-input/60 px-5 py-8 sm:px-8">
          <h2 className="text-2xl font-semibold tracking-tight">
            {q || movement
              ? 'Nenhuma reserva encontrada'
              : sinal
                ? 'Nenhuma reserva aguardando sinal'
                : pendencia
                  ? 'Nenhuma reserva com pendência'
                  : 'Nenhuma reserva ainda'}
          </h2>
          <p className="max-w-xl text-base leading-relaxed text-muted-foreground">
            {movement
              ? 'Nenhuma reserva corresponde aos filtros selecionados.'
              : q
                ? 'Confira o código (6 letras e números) ou tente parte do nome do hóspede.'
                : sinal
                  ? 'Todas as reservas com sinal pendente já foram confirmadas ou expiraram.'
                  : pendencia
                    ? 'Toda saída liberada com saldo a receber já foi paga.'
                    : 'As reservas do balcão aparecem aqui assim que forem criadas, com o saldo de cada uma.'}
          </p>
        </section>
      ) : (
        <ul aria-label="Reservas" className="flex flex-col divide-y divide-border">
          {list.items.map((r) => (
            <li key={r.code}>
              <Link
                href={`/${tenantSlug}/reservas/${r.code}`}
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
                  {/* Cancelada ou expirada não deve nada: sem "saldo" na linha. */}
                  {nothingOwed(r.status) ? null : (
                    <span className="text-muted-foreground">{balanceLabel(r.balance)}</span>
                  )}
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
              <Link href={listHref(tenantSlug, q, list.page - 1, filter, movement)}>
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
              <Link href={listHref(tenantSlug, q, list.page + 1, filter, movement)}>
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
