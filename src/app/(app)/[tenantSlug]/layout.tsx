import { ArrowUpRight, LockKeyhole, LogOut } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';

import { brandStyleSheet } from '@/brands/registry';

import { signOutAction } from '@/app/(auth)/entrar/actions';
import { BrandMark } from '@/components/brand/brand-mark';
import { HotelLogo } from '@/components/brand/hotel-logo';
import { Button } from '@/components/ui/button';
import { termsStatusFor } from '@/modules/billing/terms-acceptance';
import { ROLE_LABELS_PT } from '@/modules/invitations/invitation-email';
import { getTenantContext, hotelDisplayName } from '@/server/tenant-context';

import { BottomNav, SidebarNav } from './_shell/app-nav';
import { BillingBanner } from './_shell/billing-banner';
import { ContextBar } from './_shell/context-bar';
import { HotelSwitcher } from './_shell/hotel-switcher';
import { NavigationProgressProvider } from './_shell/nav-progress';
import { TermsBanner } from './_shell/terms-banner';

/** Com marca, o favicon da área do hotel é o ícone da marca. */
export async function generateMetadata({
  params,
}: LayoutProps<'/[tenantSlug]'>): Promise<Metadata> {
  const { tenantSlug } = await params;
  const ctx = await getTenantContext(tenantSlug);
  const { brand } = ctx;
  return {
    title: { default: `Painel · ${hotelDisplayName(ctx)}`, template: 'Painel · %s' },
    robots: { index: false, follow: false },
    ...(brand ? { icons: { icon: brand.icon } } : {}),
  };
}

/**
 * Shell do hotel. Desktop (lg+): lateral fixa. Celular: cabeçalho leve no topo e barra de
 * navegação inferior, ao alcance do polegar. Com marca, a logo do hotel substitui o
 * BrandMark e as variáveis de cor da marca valem em `:root` (inclusive nos portais).
 */
export default async function TenantLayout({ children, params }: LayoutProps<'/[tenantSlug]'>) {
  const { tenantSlug } = await params;
  const ctx = await getTenantContext(tenantSlug);
  const { brand } = ctx;
  const termsStatus = await termsStatusFor(ctx.tenantId, ctx.role, new Date());
  const multiHotel = ctx.hotels.length > 1;
  // Com marca, o nome da marca já aparece junto da logo; o do hotel só se for outro.
  const showHotelName = multiHotel || brand?.displayName !== ctx.tenant.name;
  const headerControl =
    'text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:outline-sidebar-ring dark:hover:bg-sidebar-accent';

  return (
    <NavigationProgressProvider>
      <div className="min-h-[100dvh] lg:grid lg:grid-cols-[17rem_minmax(0,1fr)]">
        {/* Sem `precedence`/`href`: o React não iça o estilo, e ele desmonta com o layout
          (ao sair da área do hotel o tema volta ao do Phzm). */}
        {brand ? <style>{brandStyleSheet(brand)}</style> : null}
        <a
          href="#conteudo"
          className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:rounded-lg focus:bg-card focus:px-4 focus:py-3 focus:text-foreground"
        >
          Pular para o conteúdo
        </a>

        {/* Lateral (desktop) */}
        <aside className="hidden overflow-y-auto bg-sidebar text-sidebar-foreground lg:sticky lg:top-0 lg:flex lg:h-[100dvh] lg:flex-col lg:gap-8 lg:px-4 lg:py-6">
          <div className="flex flex-col gap-3">
            {brand ? (
              <Link
                href={`/${tenantSlug}`}
                className="flex w-fit flex-col gap-3 rounded-lg px-2 focus-visible:outline-sidebar-ring"
              >
                {/* `lighten`: logo de fundo escuro funde na lateral, sem caixa em volta. */}
                <HotelLogo brand={brand} size="sidebar" className="mix-blend-lighten" />
                <span className="flex flex-col gap-0.5">
                  <span className="font-heading text-lg leading-snug font-semibold">
                    {brand.displayName}
                  </span>
                  <span className="text-xs text-sidebar-muted">por Phzm Hotel</span>
                </span>
              </Link>
            ) : (
              <Link
                href={`/${tenantSlug}`}
                className="w-fit rounded-lg px-2 focus-visible:outline-sidebar-ring"
              >
                <BrandMark tone="inverse" />
              </Link>
            )}
            {showHotelName ? (
              <div className="px-1">
                {multiHotel ? (
                  <HotelSwitcher current={tenantSlug} hotels={ctx.hotels} tone="inverse" />
                ) : (
                  <p className="px-2 font-heading text-lg leading-snug font-semibold">
                    {ctx.tenant.name}
                  </p>
                )}
              </div>
            ) : null}
            <p className="flex items-center gap-1.5 px-2 text-xs font-medium text-sidebar-muted">
              <LockKeyhole className="size-3.5" aria-hidden="true" />
              Painel de gestão
            </p>
          </div>
          <nav aria-label="Navegação principal" className="flex-1">
            <SidebarNav slug={tenantSlug} role={ctx.role} />
          </nav>
          <div className="flex items-center gap-3 border-t border-sidebar-border px-2 pt-5">
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium">{ctx.userName}</p>
              <p className="text-sm text-sidebar-muted">{ROLE_LABELS_PT[ctx.role]}</p>
            </div>
            <form action={signOutAction}>
              <Button
                type="submit"
                variant="ghost"
                size="icon"
                className="text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:outline-sidebar-ring"
                aria-label="Sair"
                title="Sair"
              >
                <LogOut aria-hidden="true" className="size-5" strokeWidth={1.75} />
              </Button>
            </form>
          </div>
        </aside>

        <div className="flex min-w-0 flex-col">
          <BillingBanner
            slug={tenantSlug}
            role={ctx.role}
            status={ctx.tenant.status}
            trialEndsAt={ctx.tenant.trialEndsAt}
            currentPeriodEnd={ctx.tenant.currentPeriodEnd}
            timezone={ctx.tenant.timezone}
            hasCard={ctx.tenant.hasCard}
          />
          <TermsBanner slug={tenantSlug} status={termsStatus} />
          <ContextBar slug={tenantSlug} role={ctx.role} />
          {/* Cabeçalho (celular) */}
          <header className="sticky top-0 z-20 flex items-center gap-3 border-b-2 border-sidebar-primary bg-sidebar px-4 py-2 text-sidebar-foreground lg:hidden">
            {brand ? <HotelLogo brand={brand} size="header" className="mix-blend-lighten" /> : null}
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              {multiHotel ? (
                <HotelSwitcher current={tenantSlug} hotels={ctx.hotels} tone="inverse" />
              ) : (
                <p className="truncate font-heading text-lg font-semibold">{ctx.tenant.name}</p>
              )}
              <p className="flex items-center gap-1 text-xs font-medium text-sidebar-muted">
                <LockKeyhole className="size-3 shrink-0" aria-hidden="true" />
                Painel de gestão
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <Button asChild variant="ghost" size="icon" className={headerControl}>
                <a
                  href={`/reservar/${tenantSlug}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label="Ver vitrine pública"
                >
                  <ArrowUpRight aria-hidden="true" className="size-5" />
                </a>
              </Button>
              <form action={signOutAction}>
                <Button
                  type="submit"
                  variant="ghost"
                  size="icon"
                  className={headerControl}
                  aria-label="Sair"
                  title="Sair"
                >
                  <LogOut aria-hidden="true" className="size-5" strokeWidth={1.75} />
                </Button>
              </form>
            </div>
          </header>

          <main id="conteudo" className="flex-1 px-4 pt-6 pb-28 sm:px-8 lg:px-12 lg:pt-10 lg:pb-12">
            <div className="mx-auto w-full max-w-5xl">{children}</div>
          </main>

          {/* Barra inferior (celular) */}
          <nav
            aria-label="Navegação rápida"
            className="fixed inset-x-0 bottom-0 z-20 border-t border-border bg-card/95 px-2 pb-[max(env(safe-area-inset-bottom),0.25rem)] backdrop-blur-sm lg:hidden"
          >
            <BottomNav slug={tenantSlug} role={ctx.role} />
          </nav>
        </div>
      </div>
    </NavigationProgressProvider>
  );
}
