import type { Metadata } from 'next';

import { VersionedLegalDocument, legalTitle } from '@/components/legal/legal-document';
import { findTermsVersion } from '@/modules/billing/terms';

export async function generateMetadata({
  params,
}: PageProps<'/termos/[versao]'>): Promise<Metadata> {
  const { versao } = await params;
  // Versão desconhecida vira 404: o título não ecoa o que veio na URL.
  if (findTermsVersion(versao) === null) return {};
  return { title: `${legalTitle('termos')}, versão ${versao}` };
}

/** Versões anteriores (e a anunciada) dos Termos de uso; a vigente redireciona para `/termos`. */
export default async function TermosVersaoPage({ params }: PageProps<'/termos/[versao]'>) {
  const { versao } = await params;
  return <VersionedLegalDocument kind="termos" version={versao} />;
}
