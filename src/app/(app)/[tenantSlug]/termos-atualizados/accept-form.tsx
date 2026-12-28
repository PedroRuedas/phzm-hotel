'use client';

import { useActionState } from 'react';

import { Button } from '@/components/ui/button';

import { acceptTermsAction } from './actions';

/** "Li e aceito": envia a versão mostrada; no sucesso a action leva de volta ao painel. */
export function AcceptTermsForm({ tenantSlug, version }: { tenantSlug: string; version: string }) {
  const [result, accept, pending] = useActionState(acceptTermsAction.bind(null, tenantSlug), null);

  return (
    <form action={accept} className="flex flex-col gap-3">
      <input type="hidden" name="version" value={version} />
      <Button type="submit" size="lg" className="w-full sm:w-fit" disabled={pending}>
        {pending ? 'Registrando…' : 'Li e aceito'}
      </Button>
      {result && !result.ok ? (
        <p role="alert" className="text-sm font-medium text-destructive">
          {result.error}
        </p>
      ) : null}
    </form>
  );
}
