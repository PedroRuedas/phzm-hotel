import type { Metadata } from 'next';

import { CurrentLegalDocument } from '@/components/legal/legal-document';

export const metadata: Metadata = {
  title: 'Termos de uso',
  description: 'As regras de uso do Phzm Hotel, a assinatura e as responsabilidades de cada parte.',
};

export default function TermosPage() {
  return <CurrentLegalDocument kind="termos" />;
}
