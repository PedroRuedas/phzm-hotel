import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';
import { forbidden } from 'next/navigation';

import { redirectIfTermsPending } from '@/app/(app)/[tenantSlug]/_lib/terms-gate';
import { TextField } from '@/components/form/text-field';
import { Button } from '@/components/ui/button';
import { auditFiltersSchema, listAuditLogs } from '@/modules/audit/list';
import { can } from '@/server/auth/permissions';
import { getTenantContext, hotelDisplayName } from '@/server/tenant-context';

import { dateTimeIn } from '../reservas/_lib/labels';

const CATEGORIES = [
  ['reservation', 'Reservas'],
  ['payment', 'Pagamentos'],
  ['subscription', 'Assinatura'],
  ['room', 'Quartos'],
  ['ical', 'Calendários'],
  ['member', 'Equipe'],
  ['guest', 'Hóspedes'],
  ['folio', 'Consumos'],
  ['price_rule', 'Regras de tarifa'],
  ['rate_plan', 'Planos de tarifa'],
  ['holiday', 'Feriados'],
  ['housekeeping', 'Governança'],
  ['refund', 'Estornos'],
  ['block', 'Bloqueios'],
  ['settings', 'Configurações'],
  ['tenant', 'Hotel'],
] as const;

export async function generateMetadata({
  params,
}: PageProps<'/[tenantSlug]/auditoria'>): Promise<Metadata> {
  const { tenantSlug } = await params;
  const ctx = await getTenantContext(tenantSlug);
  return { title: `Auditoria · ${hotelDisplayName(ctx)}` };
}

export default async function AuditoriaPage({
  params,
  searchParams,
}: PageProps<'/[tenantSlug]/auditoria'>) {
  const { tenantSlug } = await params;
  const ctx = await getTenantContext(tenantSlug);
  await redirectIfTermsPending(ctx);
  if (!can(ctx.role, 'settings.manage')) forbidden();

  const parsed = auditFiltersSchema.safeParse(await searchParams);
  const filters = parsed.success ? parsed.data : auditFiltersSchema.parse({});
  const { items, total, page, hasPrev, hasNext } = await listAuditLogs(
    await headers(),
    tenantSlug,
    filters,
  );
  const basePath = `/${tenantSlug}/auditoria`;
  function pageHref(nextPage: number) {
    const query = new URLSearchParams();
    if (filters.action) query.set('action', filters.action);
    if (filters.entity) query.set('entity', filters.entity);
    query.set('page', String(nextPage));
    return `${basePath}?${query}`;
  }

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-1.5">
        <h1 className="text-4xl font-semibold tracking-tight sm:text-5xl">Auditoria</h1>
        <p className="text-muted-foreground">
          Histórico de ações registradas no hotel, em ordem da mais recente.
        </p>
      </header>

      <form
        action={basePath}
        method="get"
        aria-label="Filtrar auditoria"
        className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-start"
      >
        <TextField
          key={`action-${filters.action ?? ''}`}
          label="Categoria ou ação"
          name="action"
          list="audit-categories"
          placeholder="reservation ou reservation.created"
          defaultValue={filters.action}
          maxLength={64}
          autoComplete="off"
          description="Escolha uma categoria ou digite a ação completa."
        />
        <datalist id="audit-categories">
          {CATEGORIES.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </datalist>
        <TextField
          key={`entity-${filters.entity ?? ''}`}
          label="Entidade"
          name="entity"
          defaultValue={filters.entity}
          placeholder="Ex.: reservation"
          autoComplete="off"
          maxLength={64}
        />
        <div className="flex flex-wrap gap-2 sm:pt-7">
          <Button type="submit">Filtrar</Button>
          <Button asChild variant="ghost">
            <Link href={basePath}>Limpar</Link>
          </Button>
        </div>
      </form>

      {!parsed.success ? (
        <p role="alert" className="text-sm text-destructive">
          Os filtros informados são inválidos. Confira a categoria, a entidade e a página.
        </p>
      ) : null}

      <section aria-label="Registros de auditoria" className="flex min-w-0 flex-col gap-4">
        <p className="text-sm text-muted-foreground">
          {total.toLocaleString('pt-BR')}{' '}
          {total === 1 ? 'registro encontrado' : 'registros encontrados'}
        </p>
        {items.length === 0 ? (
          <p className="rounded-2xl border border-dashed border-border p-5 text-muted-foreground">
            Nenhum registro nesta página. Altere os filtros ou volte a uma página anterior.
          </p>
        ) : (
          <>
            <ul className="grid gap-3 md:hidden">
              {items.map((item) => (
                <li key={item.id} className="min-w-0 rounded-xl border border-border bg-card p-4">
                  <dl className="grid gap-2 text-sm wrap-anywhere">
                    <div>
                      <dt className="text-muted-foreground">Ação</dt>
                      <dd className="font-medium">{item.action}</dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">Data e hora</dt>
                      <dd>
                        <time dateTime={item.createdAt.toISOString()}>
                          {dateTimeIn(item.createdAt, ctx.tenant.timezone)}
                        </time>
                      </dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">Ator</dt>
                      <dd>{item.actorName}</dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">Entidade</dt>
                      <dd>
                        {item.entity}
                        {item.entityId ? (
                          <span className="block text-muted-foreground">{item.entityId}</span>
                        ) : null}
                      </dd>
                    </div>
                  </dl>
                </li>
              ))}
            </ul>
            <table className="hidden w-full table-fixed text-left text-sm md:table">
              <caption className="sr-only">Registros de auditoria</caption>
              <thead className="text-muted-foreground">
                <tr className="border-b border-border">
                  {['Data e hora', 'Ator', 'Ação', 'Entidade'].map((label) => (
                    <th key={label} scope="col" className="px-3 py-2 font-medium">
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="wrap-anywhere">
                {items.map((item) => (
                  <tr key={item.id} className="border-b border-border/60 align-top">
                    <td className="px-3 py-3 tabular-nums">
                      <time dateTime={item.createdAt.toISOString()}>
                        {dateTimeIn(item.createdAt, ctx.tenant.timezone)}
                      </time>
                    </td>
                    <td className="px-3 py-3">{item.actorName}</td>
                    <td className="px-3 py-3 font-medium">{item.action}</td>
                    <td className="px-3 py-3">
                      {item.entity}
                      {item.entityId ? (
                        <span className="block text-muted-foreground">{item.entityId}</span>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
        <nav
          aria-label="Paginação da auditoria"
          className="flex flex-wrap items-center justify-between gap-3"
        >
          {hasPrev ? (
            <Button asChild variant="outline">
              <Link href={pageHref(page - 1)}>Anterior</Link>
            </Button>
          ) : (
            <Button disabled variant="outline">
              Anterior
            </Button>
          )}
          <span className="text-sm text-muted-foreground">
            Página {page.toLocaleString('pt-BR')}
          </span>
          {hasNext ? (
            <Button asChild variant="outline">
              <Link href={pageHref(page + 1)}>Próxima</Link>
            </Button>
          ) : (
            <Button disabled variant="outline">
              Próxima
            </Button>
          )}
        </nav>
      </section>
    </div>
  );
}
