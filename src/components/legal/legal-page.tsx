import Link from 'next/link';
import type { ReactNode } from 'react';

import { BrandMark } from '@/components/brand/brand-mark';
import { currentTermsVersion } from '@/modules/billing/terms';

export interface LegalSection {
  title: string;
  body: ReactNode;
}

/** Corpo de um texto legal (os componentes de `src/content/legal/` usam). */
export function LegalSections({ sections }: { sections: readonly LegalSection[] }) {
  return sections.map((section) => (
    <section key={section.title} className="flex flex-col gap-3">
      <h2 className="text-xl font-semibold tracking-tight">{section.title}</h2>
      <div className="flex flex-col gap-3 text-base leading-relaxed [&_ul]:list-disc [&_ul]:pl-6">
        {section.body}
      </div>
    </section>
  ));
}

/**
 * Moldura das páginas legais: mesmo cabeçalho e rodapé da landing, texto em coluna legível.
 * Sem `version`, mostra a vigente agora; `notice` é a faixa de versão anterior ou próxima.
 */
export function LegalPage({
  title,
  intro,
  version,
  notice,
  children,
}: {
  title: string;
  intro: string;
  version?: string;
  notice?: ReactNode;
  children: ReactNode;
}) {
  const shownVersion = version ?? currentTermsVersion(new Date()).version;
  return (
    <div className="flex min-h-[100dvh] flex-col">
      <header className="mx-auto flex h-18 w-full max-w-6xl items-center px-4 sm:px-8">
        <Link
          href="/"
          className="inline-flex min-h-11 items-center rounded-lg"
          aria-label="Phzm Hotel, início"
        >
          <BrandMark />
        </Link>
      </header>

      <main className="flex-1">
        <article className="mx-auto flex w-full max-w-3xl flex-col gap-8 px-4 pt-8 pb-20 sm:px-8">
          {notice ? (
            <p
              role="status"
              className="rounded-lg border border-warning bg-warning-soft px-4 py-3 text-sm font-medium"
            >
              {notice}
            </p>
          ) : null}
          <p
            role="note"
            className="rounded-lg border border-border bg-secondary px-4 py-3 text-sm font-medium"
          >
            Versão {shownVersion} — versão para revisão jurídica
          </p>
          <header className="flex flex-col gap-3">
            <h1 className="text-3xl font-semibold tracking-tight text-balance sm:text-4xl">
              {title}
            </h1>
            <p className="text-base leading-relaxed text-muted-foreground">{intro}</p>
          </header>
          {children}
        </article>
      </main>

      <footer className="border-t border-border">
        <div className="mx-auto flex w-full max-w-6xl flex-col gap-2 px-4 py-8 text-sm text-muted-foreground sm:flex-row sm:justify-between sm:px-8">
          <p>Phzm Hotel, gestão para pousadas e pequenos hotéis.</p>
          <nav aria-label="Documentos legais" className="flex gap-4">
            <Link
              href="/termos"
              className="inline-flex min-h-11 items-center underline-offset-4 hover:underline"
            >
              Termos de uso
            </Link>
            <Link
              href="/privacidade"
              className="inline-flex min-h-11 items-center underline-offset-4 hover:underline"
            >
              Privacidade
            </Link>
          </nav>
        </div>
      </footer>
    </div>
  );
}
