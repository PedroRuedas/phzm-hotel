import type { Metadata } from 'next';

import { VersionedLegalDocument, legalTitle } from '@/components/legal/legal-document';
import { findTermsVersion } from '@/modules/billing/terms';

export async function generateMetadata({
  params,
}: PageProps<'/privacidade/[versao]'>): Promise<Metadata> {
  const { versao } = await params;
  // Versão desconhecida vira 404: o título não ecoa o que veio na URL.
  if (findTermsVersion(versao) === null) return {};
  return { title: `${legalTitle('privacidade')}, versão ${versao}` };
}

/** Versões anteriores (e a anunciada) da privacidade; a vigente redireciona para `/privacidade`. */
export default async function PrivacidadeVersaoPage({
  params,
}: PageProps<'/privacidade/[versao]'>) {
  const { versao } = await params;
  return <VersionedLegalDocument kind="privacidade" version={versao} />;
}
