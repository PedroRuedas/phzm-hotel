'use client';

import { ArrowUpRight, Ellipsis, type LucideIcon } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useState } from 'react';

import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet';
import { cn } from '@/lib/utils';
import type { Role } from '@/server/auth/permissions';

import { type NavItem, bottomBarFor, navItemsFor } from './nav-items';
import { NavPending } from './nav-progress';

function hrefFor(slug: string, item: NavItem): string {
  return item.segment ? `/${slug}/${item.segment}` : `/${slug}`;
}

function useActiveKey(slug: string, items: NavItem[]): string | undefined {
  const pathname = usePathname();
  // O mais específico primeiro: '/slug/equipe' não pode cair em 'Hoje' ('/slug').
  return [...items]
    .sort((a, b) => b.segment.length - a.segment.length)
    .find((item) => {
      const href = hrefFor(slug, item);
      return item.segment
        ? pathname === href || pathname.startsWith(`${href}/`)
        : pathname === href;
    })?.key;
}

/** Lateral do desktop (lg+): lista vertical, item ativo com barra terracota e peso. */
export function SidebarNav({ slug, role }: { slug: string; role: Role }) {
  const items = navItemsFor(role);
  const active = useActiveKey(slug, items);
  return (
    <ul className="flex flex-col gap-1">
      {items.map((item) => {
        const Icon = item.icon;
        const isActive = item.key === active;
        const content = (
          <>
            <Icon aria-hidden="true" className="size-5 shrink-0" strokeWidth={1.75} />
            <span className="min-w-0 flex-1 truncate">{item.label}</span>
            {!item.available ? (
              <span className="shrink-0 rounded-full border border-sidebar-border px-2 py-0.5 text-xs whitespace-nowrap text-sidebar-muted">
                em breve
              </span>
            ) : null}
          </>
        );
        const base =
          'relative flex min-h-11 items-center gap-2.5 rounded-lg px-3 text-[0.9375rem] transition-colors';
        return (
          <li key={item.key}>
            {item.available ? (
              <Link
                href={hrefFor(slug, item)}
                aria-current={isActive ? 'page' : undefined}
                className={cn(
                  base,
                  'focus-visible:outline-sidebar-ring',
                  isActive
                    ? 'bg-sidebar-accent font-semibold text-sidebar-accent-foreground before:absolute before:inset-y-2 before:left-0 before:w-1 before:rounded-full before:bg-sidebar-primary'
                    : 'text-sidebar-foreground hover:bg-sidebar-accent/60 has-data-[pending=true]:bg-sidebar-accent/60',
                )}
              >
                {content}
                <NavPending variant="sidebar" />
              </Link>
            ) : (
              <span
                aria-disabled="true"
                className={cn(base, 'cursor-not-allowed text-sidebar-muted')}
              >
                {content}
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** Barra inferior do celular: até 4 itens disponíveis ao alcance do polegar e o "Mais". */
export function BottomNav({ slug, role }: { slug: string; role: Role }) {
  const { bar, more } = bottomBarFor(role);
  const active = useActiveKey(slug, [...bar, ...more]);
  const [open, setOpen] = useState(false);
  // A folha fecha quando a rota muda, não no clique: o link fica montado enquanto a aba
  // carrega, e o item (e a barra do topo) mostram a espera até ela chegar.
  const pathname = usePathname();
  const [openedAt, setOpenedAt] = useState(pathname);
  if (pathname !== openedAt) {
    setOpenedAt(pathname);
    setOpen(false);
  }
  const moreActive = more.some((item) => item.key === active);
  const columns = bar.length + 1;
  const base =
    'flex min-h-14 w-full flex-col items-center justify-center gap-0.5 rounded-lg px-1 py-1.5 text-xs leading-tight';

  return (
    <ul className="grid" style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}>
      {bar.map((item) => {
        const Icon = item.icon;
        const isActive = item.key === active;
        return (
          <li key={item.key} className="flex">
            <Link
              href={hrefFor(slug, item)}
              aria-current={isActive ? 'page' : undefined}
              className={cn(base, isActive ? 'font-semibold text-primary' : 'text-foreground')}
            >
              <BarIcon icon={Icon} active={isActive}>
                <NavPending variant="bar" />
              </BarIcon>
              {item.label}
            </Link>
          </li>
        );
      })}
      <li className="flex">
        <Sheet open={open} onOpenChange={setOpen}>
          <SheetTrigger
            className={cn(
              base,
              'cursor-pointer',
              moreActive ? 'font-semibold text-primary' : 'text-foreground',
            )}
          >
            <BarIcon icon={Ellipsis} active={moreActive} />
            Mais
          </SheetTrigger>
          <SheetContent side="bottom" aria-describedby={undefined}>
            <SheetHeader>
              <SheetTitle>Mais opções</SheetTitle>
            </SheetHeader>
            <nav aria-label="Mais opções" className="px-3">
              <ul className="flex flex-col gap-1">
                {more.map((item) => {
                  const Icon = item.icon;
                  const isActive = item.key === active;
                  const row = 'flex min-h-12 items-center gap-3 rounded-lg px-3 text-[0.9375rem]';
                  return (
                    <li key={item.key}>
                      {item.available ? (
                        <Link
                          href={hrefFor(slug, item)}
                          aria-current={isActive ? 'page' : undefined}
                          // Já nesta aba: não há navegação para esperar, fecha na hora.
                          onClick={isActive ? () => setOpen(false) : undefined}
                          className={cn(
                            row,
                            'transition-colors',
                            isActive
                              ? 'bg-primary/10 font-semibold text-primary'
                              : 'hover:bg-muted',
                          )}
                        >
                          <Icon aria-hidden="true" className="size-5 shrink-0" strokeWidth={1.75} />
                          <span className="flex-1">{item.label}</span>
                          <NavPending variant="sheet" />
                        </Link>
                      ) : (
                        <span
                          aria-disabled="true"
                          className={cn(row, 'cursor-not-allowed text-muted-foreground')}
                        >
                          <Icon
                            aria-hidden="true"
                            className="size-5 shrink-0 opacity-70"
                            strokeWidth={1.75}
                          />
                          <span className="flex-1">{item.label}</span>
                          <span className="rounded-full border border-border px-2 py-0.5 text-xs">
                            em breve
                          </span>
                        </span>
                      )}
                    </li>
                  );
                })}
                <li className="mt-3 border-t border-border pt-3">
                  <a
                    href={`/reservar/${slug}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex min-h-12 items-center gap-3 rounded-lg px-3 text-[0.9375rem] transition-colors hover:bg-muted"
                  >
                    <ArrowUpRight aria-hidden="true" className="size-5 shrink-0" />
                    Ver vitrine pública
                  </a>
                </li>
              </ul>
            </nav>
          </SheetContent>
        </Sheet>
      </li>
    </ul>
  );
}

function BarIcon({
  icon: Icon,
  active,
  children,
}: {
  icon: LucideIcon;
  active: boolean;
  /** O indicador de espera do link (fica por baixo do ícone). */
  children?: React.ReactNode;
}) {
  return (
    <span
      className={cn(
        'relative grid h-7 w-12 place-items-center rounded-full transition-colors',
        active && 'bg-primary/12',
      )}
    >
      {children}
      <Icon aria-hidden="true" className="relative size-5" strokeWidth={active ? 2.25 : 1.75} />
    </span>
  );
}
