import type { Metadata } from 'next';

import { StatusPage } from '@/components/status-page';

export const metadata: Metadata = { title: 'Página não encontrada' };

export default function NotFound() {
  return (
    <StatusPage code="404" title="Não encontramos esta página">
      <p>O endereço pode ter mudado ou o hotel não existe. Confira o link e tente de novo.</p>
    </StatusPage>
  );
}
