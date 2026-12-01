'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

import { cn } from '@/lib/utils';
import type { Role } from '@/server/auth/permissions';

import { BOTTOM_BAR_LIMIT, type NavItem, navItemsFor } from './nav-items';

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
                    : 'text-sidebar-foreground hover:bg-sidebar-accent/60',
                )}
              >
                {content}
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

/** Barra inferior do celular: ações ao alcance do polegar, até 5 itens. */
export function BottomNav({ slug, role }: { slug: string; role: Role }) {
  const items = navItemsFor(role).slice(0, BOTTOM_BAR_LIMIT);
  const active = useActiveKey(slug, items);
  return (
    <ul className="grid" style={{ gridTemplateColumns: `repeat(${items.length}, minmax(0, 1fr))` }}>
      {items.map((item) => {
        const Icon = item.icon;
        const isActive = item.key === active;
        const base =
          'flex min-h-14 flex-col items-center justify-center gap-0.5 px-1 py-1.5 text-xs leading-tight';
        return (
          <li key={item.key} className="flex">
            {item.available ? (
              <Link
                href={hrefFor(slug, item)}
                aria-current={isActive ? 'page' : undefined}
                className={cn(
                  base,
                  'w-full rounded-lg',
                  isActive ? 'font-semibold text-primary' : 'text-foreground',
                )}
              >
                <span
                  className={cn(
                    'grid h-7 w-12 place-items-center rounded-full transition-colors',
                    isActive && 'bg-primary/12',
                  )}
                >
                  <Icon
                    aria-hidden="true"
                    className="size-5"
                    strokeWidth={isActive ? 2.25 : 1.75}
                  />
                </span>
                {item.label}
              </Link>
            ) : (
              <span aria-disabled="true" className={cn(base, 'w-full text-muted-foreground')}>
                <span className="grid h-7 w-12 place-items-center">
                  <Icon aria-hidden="true" className="size-5 opacity-70" strokeWidth={1.75} />
                </span>
                <span className="truncate">{item.label}</span>
                <span className="text-[0.6875rem]">em breve</span>
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}
