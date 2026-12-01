import Link from 'next/link';

import { BrandMark } from '@/components/brand/brand-mark';

/**
 * Telas de entrada: no desktop, painel verde-mata à esquerda (a "recepção") e o
 * formulário à direita; no celular, só a marca e o formulário, sem distrações.
 */
export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="grid min-h-[100dvh] lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
      <aside className="relative hidden overflow-hidden bg-sidebar text-sidebar-foreground lg:flex lg:flex-col lg:justify-between lg:p-12">
        <Link href="/" className="w-fit rounded-lg">
          <BrandMark tone="inverse" />
        </Link>
        <div className="max-w-md">
          <p
            className="font-heading text-4xl leading-[1.15] tracking-tight text-balance"
            style={{ fontVariationSettings: '"SOFT" 50' }}
          >
            A recepção em ordem, para você cuidar de quem chega.
          </p>
          <p className="mt-5 text-base leading-relaxed text-sidebar-muted">
            Mapa de quartos, reservas e governança no mesmo lugar, do balcão ao celular da
            camareira.
          </p>
        </div>
        <p className="text-sm text-sidebar-muted">Feito para pousadas de 5 a 50 quartos.</p>
        {/* Textura: arco suave em terracota, eco da telha colonial. */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -right-40 -bottom-40 size-[28rem] rounded-full border-[3.5rem] border-sidebar-primary/15"
        />
      </aside>
      <main className="flex flex-col px-4 py-8 sm:px-8 lg:items-center lg:justify-center lg:py-16">
        <Link href="/" className="mb-10 w-fit rounded-lg lg:hidden">
          <BrandMark />
        </Link>
        <div className="w-full max-w-md">{children}</div>
      </main>
    </div>
  );
}
