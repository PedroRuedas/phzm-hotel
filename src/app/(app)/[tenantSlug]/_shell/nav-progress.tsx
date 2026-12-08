'use client';

import { LoaderCircle } from 'lucide-react';
import { useLinkStatus } from 'next/link';
import { createContext, useCallback, useContext, useEffect, useId, useState } from 'react';

import { RouteProgress } from '@/components/loading/route-progress';
import { cn } from '@/lib/utils';

type Report = (id: string, pending: boolean) => void;

const ReportContext = createContext<Report>(() => {});

/**
 * Barra de progresso do shell enquanto um item do menu espera a rota (antes de o `loading.tsx`
 * ou a página chegarem). Cada `NavPending` avisa aqui o estado do seu link; com qualquer um
 * pendente, a barra aparece no topo da área de conteúdo e o `#conteudo` fica `aria-busy`
 * (o conteúdo que está ali vai ser trocado). Se um `loading.tsx` já mostra a barra dele, esta
 * se esconde (globals.css): nunca duas.
 */
export function NavigationProgressProvider({ children }: { children: React.ReactNode }) {
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const report = useCallback<Report>((id, isPending) => {
    setPending((prev) => {
      if (prev.has(id) === isPending) return prev;
      const next = new Set(prev);
      if (isPending) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  const busy = pending.size > 0;
  useEffect(() => {
    // O <main id="conteudo"> é do layout (servidor); aqui só o atributo, enquanto espera.
    const main = document.getElementById('conteudo');
    if (!main || !busy) return;
    main.setAttribute('aria-busy', 'true');
    return () => main.removeAttribute('aria-busy');
  }, [busy]);
  return (
    <ReportContext.Provider value={report}>
      {children}
      {busy ? <RouteProgress scope="content" source="nav" /> : null}
    </ReportContext.Provider>
  );
}

/**
 * Retorno imediato no item clicado (`useLinkStatus`: precisa estar dentro do `<Link>`).
 * Sempre renderizado e de tamanho fixo (só a opacidade muda): sem layout shift. Aparece com
 * um atraso curto, para não piscar quando a rota já veio pelo prefetch.
 * `sidebar`/`sheet`: girador à direita do item (cor da lateral escura / do tema);
 * `bar`: o fundo do ícone da barra inferior pulsa.
 */
export function NavPending({ variant }: { variant: 'sidebar' | 'sheet' | 'bar' }) {
  const { pending } = useLinkStatus();
  const report = useContext(ReportContext);
  const id = useId();
  useEffect(() => {
    report(id, pending);
    return () => report(id, false);
  }, [id, pending, report]);

  if (variant === 'bar') {
    return (
      <span
        aria-hidden="true"
        data-slot="nav-pending"
        data-pending={pending}
        className={cn(
          'absolute inset-0 rounded-full bg-primary/20 opacity-0 transition-opacity delay-100 duration-200 motion-reduce:transition-none',
          pending && 'animate-pulse opacity-100 motion-reduce:animate-none',
        )}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      data-slot="nav-pending"
      data-pending={pending}
      className={cn(
        'grid size-4 shrink-0 place-items-center opacity-0 transition-opacity delay-100 duration-200 motion-reduce:transition-none',
        variant === 'sidebar' ? 'text-sidebar-primary' : 'text-primary',
        pending && 'opacity-100',
      )}
    >
      <LoaderCircle
        className={cn('size-4', pending && 'animate-spin motion-reduce:animate-none')}
        strokeWidth={2}
      />
    </span>
  );
}
