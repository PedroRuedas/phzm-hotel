import type { Metadata } from 'next';

import { CurrentLegalDocument } from '@/components/legal/legal-document';

export const metadata: Metadata = {
  title: 'Política de privacidade',
  description:
    'Quais dados o Phzm Hotel trata, por quê, por quanto tempo e como pedir exportação ou anonimização.',
};

export default function PrivacidadePage() {
  return <CurrentLegalDocument kind="privacidade" />;
}
