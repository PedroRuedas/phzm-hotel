'use client';

import { StatusPage } from '@/components/status-page';

export default function AppError({ error, reset }: { error: unknown; reset: () => void }) {
  const digest =
    error instanceof Error && 'digest' in error && typeof error.digest === 'string'
      ? error.digest
      : undefined;

  return (
    <StatusPage code="500" title="Não foi possível carregar esta página" onRetry={reset}>
      <p>Tente novamente ou volte ao início.</p>
      {digest ? <p className="mt-3 text-sm break-all">Referência do erro: {digest}</p> : null}
    </StatusPage>
  );
}
