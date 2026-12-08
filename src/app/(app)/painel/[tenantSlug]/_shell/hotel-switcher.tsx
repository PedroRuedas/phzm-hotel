'use client';

import { ChevronsUpDown } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useId } from 'react';

import { cn } from '@/lib/utils';

/**
 * Seletor de hotel (só aparece com 2+ hotéis). `<select>` nativo: no celular abre o
 * seletor do sistema, acessível por teclado e leitor de tela sem esforço extra.
 */
export function HotelSwitcher({
  current,
  hotels,
  tone = 'default',
}: {
  current: string;
  hotels: Array<{ slug: string; name: string }>;
  tone?: 'default' | 'inverse';
}) {
  const router = useRouter();
  const id = useId();
  return (
    <div className="relative">
      <label htmlFor={id} className="sr-only">
        Trocar de hotel
      </label>
      <select
        id={id}
        value={current}
        onChange={(event) => router.push(`/painel/${event.target.value}`)}
        className={cn(
          'h-11 w-full appearance-none truncate rounded-lg border py-2 pr-10 pl-3 font-heading text-base font-semibold',
          tone === 'inverse'
            ? 'border-sidebar-border bg-sidebar-accent text-sidebar-foreground focus-visible:outline-sidebar-ring'
            : 'border-input bg-card text-foreground',
        )}
      >
        {hotels.map((hotel) => (
          <option key={hotel.slug} value={hotel.slug}>
            {hotel.name}
          </option>
        ))}
      </select>
      <ChevronsUpDown
        aria-hidden="true"
        className="pointer-events-none absolute top-1/2 right-3 size-4 -translate-y-1/2 opacity-70"
      />
    </div>
  );
}
