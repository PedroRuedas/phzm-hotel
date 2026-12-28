import { notFound, redirect } from 'next/navigation';
import { connection } from 'next/server';
import { createElement } from 'react';

import { type LegalKind, legalComponent } from '@/content/legal/registry';
import {
  TERMS_VERSIONS,
  currentTermsVersion,
  findTermsVersion,
  termsVersionIndex,
} from '@/modules/billing/terms';

import { LegalPage } from './legal-page';

const COPY: Record<LegalKind, { title: string; intro: string }> = {
  termos: {
    title: 'Termos de uso',
    intro:
      'Texto simples, em português, sobre o que esperamos de você e o que você pode esperar de nós.',
  },
  privacidade: {
    title: 'Política de privacidade',
    intro: 'Como tratamos os dados de hóspedes e da equipe do hotel, em linguagem direta.',
  },
};

export function legalTitle(kind: LegalKind): string {
  return COPY[kind].title;
}

const DATE_FORMAT = new Intl.DateTimeFormat('pt-BR', {
  timeZone: 'America/Sao_Paulo',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
});

/** `dd/MM/yyyy` no fuso de São Paulo (as versões começam à meia-noite de lá). */
export function formatLegalDate(date: Date): string {
  return DATE_FORMAT.format(date);
}

/**
 * Faixa de uma versão que não é a vigente: "Versão anterior, vigente de … a …" (até a véspera da
 * seguinte) ou, para a anunciada, "Próxima versão, vigente a partir de …".
 */
export function legalVersionNotice(version: string, now: Date): string | null {
  const entry = findTermsVersion(version);
  if (entry === null || entry.version === currentTermsVersion(now).version) return null;
  if (entry.effectiveAt.getTime() > now.getTime()) {
    return `Próxima versão, vigente a partir de ${formatLegalDate(entry.effectiveAt)}.`;
  }
  const next = TERMS_VERSIONS[termsVersionIndex(version) + 1];
  const until = next ? new Date(next.effectiveAt.getTime() - 1) : now;
  return `Versão anterior, vigente de ${formatLegalDate(entry.effectiveAt)} a ${formatLegalDate(until)}.`;
}

/** `/termos` e `/privacidade`: a versão vigente agora (calculada a cada requisição). */
export async function CurrentLegalDocument({ kind }: { kind: LegalKind }) {
  // A vigente depende da hora: a página não pode ser pré-renderizada no build.
  await connection();
  const { version } = currentTermsVersion(new Date());
  const Body = legalComponent(kind, version);
  if (!Body) notFound();
  return (
    <LegalPage title={COPY[kind].title} intro={COPY[kind].intro} version={version}>
      {createElement(Body)}
    </LegalPage>
  );
}

/**
 * `/termos/[versao]` e `/privacidade/[versao]`: versão desconhecida → 404; a vigente redireciona
 * para a página sem versão; as outras aparecem com a faixa.
 */
export async function VersionedLegalDocument({
  kind,
  version,
}: {
  kind: LegalKind;
  version: string;
}) {
  const Body = legalComponent(kind, version);
  if (!Body) notFound();
  await connection();
  const now = new Date();
  if (version === currentTermsVersion(now).version) redirect(`/${kind}`);
  return (
    <LegalPage
      title={COPY[kind].title}
      intro={COPY[kind].intro}
      version={version}
      notice={legalVersionNotice(version, now)}
    >
      {createElement(Body)}
    </LegalPage>
  );
}
